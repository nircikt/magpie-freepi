import test from "node:test"
import assert from "node:assert/strict"

import { createClient, USER_AGENT } from "../src/client.mjs"

test("流式 chat 的 timeout 只覆盖到响应头：响应体慢于 timeout 也不会被总超时杀掉", async () => {
  const client = createClient({
    fetchImpl: async () => new Response(new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode("data: 1\n\n"))
        await new Promise((resolve) => setTimeout(resolve, 120))
        controller.enqueue(new TextEncoder().encode("data: 2\n\n"))
        controller.close()
      },
    }), { status: 200, headers: { "content-type": "text/event-stream" } }),
  })
  const res = await client.chat({ token: "t", bodyText: "{}", stream: true, timeout: 40 })
  assert.equal(res.status, 200)
  assert.equal(await res.text(), "data: 1\n\ndata: 2\n\n")
})

test("client 统一发送 user-agent: magpie-freepi/<版本>（调用方未显式指定时）", async () => {
  const calls = []
  const client = createClient({
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    },
  })
  await client.chat({ token: "t", bodyText: "{}", stream: false, headers: { "x-turn-id": "turn-1" } })
  assert.match(USER_AGENT, /^magpie-freepi\/\d+\.\d+\.\d+$/u)
  assert.equal(calls[0].init.headers.get("user-agent"), USER_AGENT)
  assert.equal(calls[0].init.headers.get("x-turn-id"), "turn-1")
})