import test from "node:test"
import assert from "node:assert/strict"

import { createRelay, normalizeChatBody } from "../src/relay.mjs"
import { MODEL_DEFS } from "../src/provider.mjs"
import { json, sse } from "./helpers.mjs"

const CHAT_URL = "https://api.freepi.ai/v1/chat/completions"

function clientFrom(sequence) {
  let index = 0
  const client = {
    chatCalls: [],
    resetCalls: [],
    async chat(args) {
      client.chatCalls.push(args)
      const item = sequence[Math.min(index, sequence.length - 1)]
      index += 1
      return typeof item === "function" ? item(args) : item
    },
    async sessionReset(token) {
      client.resetCalls.push({ token })
      return json({ released: true })
    },
  }
  return client
}

function adsStub() {
  const state = { turns: 0, forced: 0, turnId: "" }
  return {
    state,
    async noteUserTurn() {
      state.turns += 1
      state.turnId = `turn-test-${state.turns}`
      return state.turnId
    },
    turnIdFor() {
      return state.turnId || "turn-test"
    },
    async force() {
      state.forced += 1
      return { ok: true }
    },
    sessionFor() {
      return "magpie-test"
    },
  }
}

function relayFor(client, ads = adsStub()) {
  return {
    ads,
    fetch: createRelay({
      getAuth: async () => ({ access: "tok", uid: "uuid-1" }),
      client,
      adKeeper: ads,
      sleepImpl: async () => {},
    }),
  }
}

const chatInit = (body) => ({ method: "POST", body: JSON.stringify(body) })

test("OpenAI SDK 写法归一：developer/max_completion_tokens/reasoning/空工具轮", () => {
  const body = normalizeChatBody({
    model: "particle",
    max_completion_tokens: 123,
    messages: [
      { role: "developer", content: "system instructions" },
      { role: "assistant", content: null, tool_calls: [{ id: "call-1" }] },
      { role: "assistant", content: "ok", reasoning_content: "trace", tool_calls: [{ id: "call-2" }] },
    ],
  })
  assert.equal(body.max_tokens, 123)
  assert.equal("max_completion_tokens" in body, false)
  assert.equal(body.messages[0].role, "system")
  assert.equal(body.messages[1].content, " ")
  assert.equal(body.messages[2].reasoning, "trace")
  assert.equal("reasoning_content" in body.messages[2], false)
  assert.equal(body.messages[2].content, "ok")
})

test("relay 把归一后的请求体发给上游", async () => {
  const client = clientFrom([json({ choices: [] })])
  const { fetch: relay } = relayFor(client)
  await relay(CHAT_URL, chatInit({
    model: "freepi/particle",
    max_completion_tokens: 64,
    messages: [{ role: "developer", content: "be precise" }],
  }))
  const sent = JSON.parse(client.chatCalls[0].bodyText)
  assert.equal(sent.model, "particle")
  assert.equal(sent.max_tokens, 64)
  assert.equal(sent.messages[0].role, "system")
})

test("relay 无模型前缀时也发送归一后的请求体", async () => {
  const client = clientFrom([json({ choices: [] })])
  const { fetch: relay } = relayFor(client)
  await relay(CHAT_URL, chatInit({
    model: "particle",
    max_completion_tokens: 64,
    messages: [{ role: "developer", content: "be precise" }],
  }))
  const sent = JSON.parse(client.chatCalls[0].bodyText)
  assert.equal(sent.model, "particle")
  assert.equal(sent.max_tokens, 64)
  assert.equal("max_completion_tokens" in sent, false)
  assert.equal(sent.messages[0].role, "system")
})

test("account_review 只认业务码/明确文案，普通 429 的 contact support 不误判一天冷却", async () => {
  const client = clientFrom([json({ code: "rate_limited", message: "please contact support if this persists" }, 429)])
  const { fetch: relay } = relayFor(client)
  const res = await relay(CHAT_URL, chatInit({ model: "particle", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(res.status, 429)
  assert.notEqual(res.headers.get("retry-after"), "3600")
  assert.equal(res.headers.get("X-Magpie-Sign-In"), null)

  const reviewClient = clientFrom([json({ code: "account_review", message: "under review" }, 429)])
  const review = await relayFor(reviewClient).fetch(CHAT_URL, chatInit({ model: "particle", messages: [{ role: "user", content: "hi" }] }))
  assert.equal(review.status, 429)
  assert.equal(review.headers.get("retry-after"), "3600")
  assert.equal(review.headers.get("X-Magpie-Sign-In"), "kept")
})

test("/models 由插件自己回答，不打上游", async () => {
  const client = clientFrom([json({ nope: true }, 500)])
  const { fetch: relay } = relayFor(client)
  const response = await relay("https://api.freepi.ai/v1/models", { method: "GET" })
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.object, "list")
  assert.equal(body.data.length, MODEL_DEFS.length)
  assert.equal(client.chatCalls.length, 0)
})

test("成功的流式响应透传（内容/状态/content-type 不变，旁路看门狗不缓冲）", async () => {
  const upstream = sse('data: {"choices":[]}\n\n')
  const client = clientFrom([upstream])
  const { fetch: relay } = relayFor(client)

  const response = await relay(CHAT_URL, chatInit({
    model: "freepi/deepseek-v4.1-flash",
    messages: [{ role: "user", content: "hi" }],
    stream: true,
  }))

  assert.equal(response.status, 200)
  assert.match(response.headers.get("content-type"), /event-stream/u)
  assert.equal(await response.text(), 'data: {"choices":[]}\n\n')
  assert.equal(client.chatCalls.length, 1)
  assert.equal(client.chatCalls[0].stream, true)
  assert.equal(JSON.parse(client.chatCalls[0].bodyText).model, "deepseek-v4.1-flash")
})

test("409 concurrent_session：先 /session/reset 再重试", async () => {
  const ok = json({ choices: [] })
  const client = clientFrom([json({ code: "concurrent_session" }, 409), ok])
  const { fetch: relay } = relayFor(client)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 200)
  assert.equal(client.resetCalls.length, 1)
  assert.equal(client.chatCalls.length, 2)
})

test("429 concurrent：短退避重试，仍失败则落 429 rate_limited", async () => {
  const client = clientFrom([() => json({ code: "concurrent", message: "one request at a time" }, 429)])
  const { fetch: relay } = relayFor(client)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 429)
  const body = await response.json()
  assert.equal(body.error.code, "rate_limited")
  assert.match(body.error.message, /同一账号同时只允许一个请求/u)
  assert.equal(client.chatCalls.length, 4)
})

test("429 concurrent_session 也走 /session/reset（上游两种状态码都可能）", async () => {
  const ok = json({ choices: [] })
  const client = clientFrom([json({ code: "concurrent_session" }, 429), ok])
  const { fetch: relay } = relayFor(client)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 200)
  assert.equal(client.resetCalls.length, 1)
})

test("429 ads_required 也补刷广告后重试", async () => {
  const ok = json({ choices: [] })
  const client = clientFrom([json({ code: "ads_required" }, 429), ok])
  const ads = adsStub()
  const { fetch: relay } = relayFor(client, ads)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 200)
  assert.equal(ads.state.forced, 1)
})

test("402 / 403 ads_required：补刷广告后重试成功", async () => {
  const ok = json({ choices: [] })
  const client = clientFrom([json({ code: "ads_required" }, 403), ok])
  const ads = adsStub()
  const { fetch: relay } = relayFor(client, ads)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 200)
  assert.equal(ads.state.forced, 1)
  assert.equal(client.chatCalls.length, 2)
})

test("401 → session_expired（让 magpie 标记账号）", async () => {
  const client = clientFrom([json({ code: "unauthorized" }, 401)])
  const { fetch: relay } = relayFor(client)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 401)
  const body = await response.json()
  assert.equal(body.error.code, "session_expired")
  assert.match(body.error.message, /登录/u)
})

test("403 model_requires_credits → 403 + kept（模型级搁置，账号保持登录）", async () => {
  const client = clientFrom([
    json({ code: "model_requires_credits", message: "This model is for credit users." }, 403),
  ])
  const { fetch: relay } = relayFor(client)

  // R17-6: 这是模型级终局，不是账号限流。回 429 会让宿主把同一请求反复重打（本机只有一个账号），
  // 契约里的模型级错误是 403/404 + kept：只搁置这个模型、账号继续可用。
  const response = await relay(CHAT_URL, chatInit({ model: "kimi-k3.1-pro", messages: [] }))
  assert.equal(response.status, 403)
  const body = await response.json()
  assert.equal(body.error.code, "invalid_request")
  assert.match(body.error.message, /kimi-k3\.1-pro/u)
  assert.match(body.error.message, /credit users/u)
  assert.equal(response.headers.get("x-magpie-sign-in"), "kept")
  assert.equal(client.chatCalls.length, 1)
})

test("402 额度耗尽 → 429（可换号），沿用上游 retry_after_seconds", async () => {
  const client = clientFrom([
    json({ code: "insufficient_credits", message: "no credits", retry_after_seconds: 120 }, 402),
  ])
  const { fetch: relay } = relayFor(client)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 429)
  const body = await response.json()
  assert.equal(body.error.code, "rate_limited")
  assert.match(body.error.message, /免费额度已用尽/u)
  assert.equal(response.headers.get("retry-after"), "120")
  assert.equal(client.chatCalls.length, 1)
})

test("426 / upgrade_required → 503，提示更新客户端而不是裸 426", async () => {
  const client = clientFrom([
    json({ code: "upgrade_required", message: "your free-pi-cli is out of date" }, 426),
  ])
  const { fetch: relay } = relayFor(client)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 503)
  const body = await response.json()
  assert.equal(body.error.code, "upstream_unavailable")
  assert.match(body.error.message, /更新客户端版本/u)
  assert.match(body.error.message, /0\.6\.45/u)
  assert.equal(response.headers.get("retry-after"), "3600")
})

test("403 premium_allowance / reward_required 也是模型级终局 → 403 + kept", async () => {
  for (const code of ["premium_allowance", "reward_required"]) {
    const client = clientFrom([json({ code, message: "switch to the default model" }, 403)])
    const { fetch: relay } = relayFor(client)
    const response = await relay(CHAT_URL, chatInit({ model: "kimi-k3.1-pro", messages: [] }))
    assert.equal(response.status, 403, code)
    assert.equal((await response.json()).error.code, "invalid_request", code)
    assert.equal(response.headers.get("x-magpie-sign-in"), "kept", code)
  }
})

test("403 consent_required → 401 session_expired（重新登录会重新提交 consent）", async () => {
  const client = clientFrom([json({ code: "consent_required" }, 403)])
  const { fetch: relay } = relayFor(client)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 401)
  const body = await response.json()
  assert.equal(body.error.code, "session_expired")
  assert.match(body.error.message, /同意条款/u)
})

test("429 concurrent 带很长的 Retry-After：直接回 429，不在插件里等", async () => {
  const client = clientFrom([json({ code: "concurrent", message: "one request" }, 429, { "retry-after": "30" })])
  const { fetch: relay } = relayFor(client)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 429)
  assert.equal(response.headers.get("retry-after"), "30")
  assert.equal(client.chatCalls.length, 1)
})

test("其它上游错误原样透传（保留厂商 message）", async () => {
  const client = clientFrom([json({ error: { message: "unsupported parameter", code: "bad_request" } }, 400)])
  const { fetch: relay } = relayFor(client)

  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.equal(body.error.message, "unsupported parameter")
})

test("不支持的端点用 501，不用 404", async () => {
  const client = clientFrom([json({}, 200)])
  const { fetch: relay } = relayFor(client)
  const response = await relay("https://api.freepi.ai/v1/embeddings", { method: "POST", body: "{}" })
  assert.equal(response.status, 501)
  const body = await response.json()
  assert.equal(body.error.code, "not_implemented")
})

test("非法 JSON / 缺 model → 400 invalid_request", async () => {
  const client = clientFrom([json({}, 200)])
  const { fetch: relay } = relayFor(client)

  const bad = await relay(CHAT_URL, { method: "POST", body: "{oops" })
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).error.code, "invalid_request")

  const noModel = await relay(CHAT_URL, { method: "POST", body: JSON.stringify({ messages: [] }) })
  assert.equal(noModel.status, 400)
  assert.equal((await noModel.json()).error.code, "invalid_request")
})

test("网络错误 → 503（可重试），超时 → 504", async () => {
  const netClient = clientFrom([() => Promise.reject(new Error("ECONNRESET"))])
  const net = await relayFor(netClient).fetch(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(net.status, 503)
  assert.equal((await net.json()).error.code, "upstream_unavailable")

  const slowClient = clientFrom([() => Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }))])
  const slow = await relayFor(slowClient).fetch(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(slow.status, 504)
  assert.equal((await slow.json()).error.code, "upstream_timeout")
})

test("连接层 ECONNRESET：sessionReset 清会话后重试，第二次成功即返回 200", async () => {
  const answer = { id: "chatcmpl-x", choices: [{ message: { role: "assistant", content: "OK" } }] }
  const client = clientFrom([
    () => Promise.reject(new Error("ECONNRESET")),
    () => json(answer, 200),
  ])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), answer)
  assert.equal(client.chatCalls.length, 2)
  assert.equal(client.resetCalls.length, 1, "重试前清掉可能被半开请求占住的会话")
})

test("连接层错误重试次数有上限：最多补 2 次（共 3 次），用尽后 503 并说明已重试", async () => {
  const client = clientFrom([() => Promise.reject(new Error("ECONNRESET"))])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 503)
  assert.equal(client.chatCalls.length, 3, "首请求 + 2 次重试")
  assert.equal(client.resetCalls.length, 2)
  const body = await response.json()
  assert.equal(body.error.code, "upstream_unavailable")
  assert.match(body.error.message, /已重试 2 次/u)
})

test("超时（504）不进入连接层重试：只发一次", async () => {
  const client = clientFrom([() => Promise.reject(Object.assign(new Error("timeout"), { name: "TimeoutError" }))])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 504)
  assert.equal(client.chatCalls.length, 1)
})

test("stream 请求收到 200+JSON 错误信封：归一为错误，不当流透传（A1）", async () => {
  const client = clientFrom([json({ error: { message: "quota exhausted", code: "insufficient_credits", status: 402 } }, 200)])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "particle", messages: [], stream: true }))
  assert.equal(response.status, 402)
  const body = await response.json()
  assert.equal(body.error.code, "upstream_error")
  assert.match(body.error.message, /quota exhausted/u)
})

test("stream 请求收到 200+JSON 正常 completion：保留 body 回 200", async () => {
  const completion = { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }
  const client = clientFrom([json(completion, 200)])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "particle", messages: [], stream: true }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), completion)
})

test("403 图片输入不可用：请求级 400，不做账号 backoff、不搁置模型", async () => {
  const client = clientFrom([json({ code: "free_pi_error", message: "image input is not available for this account" }, 403)])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "glm-5.3-flash", messages: [] }))
  // R17-6: 确定性请求级错误。429 会让宿主把同一个带图请求反复重打；400 不重试也不搁置模型。
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.equal(body.error.code, "invalid_request")
  assert.match(body.error.message, /图片输入/u)
  assert.equal(response.headers.get("retry-after"), null)
  assert.equal(client.chatCalls.length, 1)
})

test("403 account_review：审核终局按额度不足路由，带 kept 与长 retry-after", async () => {
  const client = clientFrom([json({ code: "account_review", message: "this account is under review; contact support" }, 403)])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "glm-5.3-flash", messages: [] }))
  assert.equal(response.status, 429)
  const body = await response.json()
  assert.match(body.error.message, /额度不足/u)
  assert.match(body.error.message, /审核/u)
  assert.equal(response.headers.get("retry-after"), "3600")
  assert.equal(response.headers.get("X-Magpie-Sign-In"), "kept")
  assert.equal(client.chatCalls.length, 1)
})

test("403 图片输入不可用：摘掉图片片段按纯文本重试，返回真实回答", async () => {
  const answer = { id: "chatcmpl-x", object: "chat.completion", choices: [{ message: { role: "assistant", content: "文字部分我看到了" } }] }
  let calls = 0
  const client = {
    chatCalls: [],
    resetCalls: [],
    async chat(args) {
      client.chatCalls.push(args)
      calls += 1
      if (calls === 1) return json({ code: "free_pi_error", message: "image input is not available for this account" }, 403)
      return json(answer, 200)
    },
    async sessionReset() { return json({ released: true }) },
  }
  const messages = [{ role: "user", content: [
    { type: "text", text: "这张图里是什么" },
    { type: "image_url", image_url: { url: "base64,AAAA" } },
  ] }]
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "glm-5.3-flash", messages }))
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), answer)
  assert.equal(client.chatCalls.length, 2)
  const second = JSON.parse(client.chatCalls[1].bodyText)
  assert.equal(second.messages[0].content, "这张图里是什么")
  assert.equal(JSON.stringify(second).includes("image_url"), false)
})

test("403 图片输入不可用：没有图片片段可摘时按请求级 400 返回", async () => {
  const client = clientFrom([json({ code: "free_pi_error", message: "image input is not available for this account" }, 403)])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "glm-5.3-flash", messages: [] }))
  assert.equal(response.status, 400)
  const body = await response.json()
  assert.equal(body.error.code, "invalid_request")
  assert.equal(client.chatCalls.length, 1)
})

test("透传上游错误时删 content-encoding/length（body 已解码）", async () => {
  const client = clientFrom([json({ error: { message: "bad" } }, 400, { "content-encoding": "gzip", "content-length": "999" })])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "particle", messages: [] }))
  assert.equal(response.status, 400)
  assert.equal(response.headers.get("content-encoding"), null)
  assert.equal(response.headers.get("content-length"), null)
})

test("流式空闲看门狗：首块后挂死超阈值则中断流（不等满总超时）", async () => {
  const hang = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'))
    },
    async pull() {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    },
  })
  const upstream = new Response(hang, { status: 200, headers: { "content-type": "text/event-stream" } })
  const client = clientFrom([upstream])
  const relay = createRelay({
    getAuth: async () => ({ access: "tok", uid: "uuid-1" }),
    client,
    adKeeper: adsStub(),
    sleepImpl: async () => {},
    streamIdleMs: 30,
  })
  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [], stream: true }))
  assert.equal(response.status, 200)
  const error = await Promise.race([
    response.text().then(() => null, (reason) => reason),
    new Promise((resolve) => setTimeout(() => resolve(new Error("watchdog timeout")), 500)),
  ])
  assert.match(String(error?.message ?? error), /空闲/u)
})

test("客户端版本向上协商到上游 min（不低于 min，避免全量 426）", async () => {
  const { noteClientVersion, resetShared } = await import("../src/state.mjs")
  resetShared()
  noteClientVersion({ min: "0.6.50", latest: "0.6.51" })
  const client = clientFrom([sse('data: {}\n\n')])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "particle", messages: [], stream: true }))
  assert.equal(response.status, 200)
  assert.equal(client.chatCalls[0].headers["x-client-version"], "0.6.50")
  await response.text()
  resetShared()
})

test("200+非SSE 重建 Response 也删压缩头（body 已解码）", async () => {
  const completion = { choices: [{ message: { content: "ok" } }] }
  const client = clientFrom([json(completion, 200, { "content-encoding": "gzip", "content-length": "999" })])
  const response = await relayFor(client).fetch(CHAT_URL, chatInit({ model: "particle", messages: [], stream: true }))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get("content-encoding"), null)
  assert.equal(response.headers.get("content-length"), null)
  assert.deepEqual(await response.json(), completion)
})

test("看门狗只认真实 data: 续期：keepalive 注释不续期，挂死仍被中断", async () => {
  const keepaliveThenHang = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(": keepalive\n\n"))
    },
    async pull() {
      await new Promise((resolve) => setTimeout(resolve, 1_000))
    },
  })
  const upstream = new Response(keepaliveThenHang, { status: 200, headers: { "content-type": "text/event-stream" } })
  const client = clientFrom([upstream])
  const relay = createRelay({
    getAuth: async () => ({ access: "tok", uid: "uuid-1" }),
    client,
    adKeeper: adsStub(),
    sleepImpl: async () => {},
    streamIdleMs: 30,
  })
  const response = await relay(CHAT_URL, chatInit({ model: "particle", messages: [], stream: true }))
  const error = await Promise.race([
    response.text().then(() => null, (reason) => reason),
    new Promise((resolve) => setTimeout(() => resolve(new Error("watchdog timeout")), 500)),
  ])
  assert.match(String(error?.message ?? error), /空闲/u)
})
