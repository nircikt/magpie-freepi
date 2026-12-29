import { createRequire } from "node:module"
import { ORIGIN, INFERENCE_ORIGIN, BROWSER_ORIGIN, CLIENT_VERSION, CONSENT_VERSION, REQUEST_TIMEOUT_MS, CHAT_TIMEOUT_MS } from "./provider.mjs"

const VERSION = createRequire(import.meta.url)("../package.json").version
export const USER_AGENT = `magpie-freepi/${VERSION}`

function localeDefaults() {
  try {
    const { timeZone, locale } = Intl.DateTimeFormat().resolvedOptions()
    return { timeZone: timeZone || "Asia/Shanghai", locale: locale || "en-US" }
  } catch {
    return { timeZone: "Asia/Shanghai", locale: "en-US" }
  }
}

const LOCALE = localeDefaults()
const APP_HEADERS = Object.freeze({
  "x-client-version": CLIENT_VERSION,
  "x-client-os": process.platform || "win32",
  "x-client-arch": process.arch || "x64",
  "x-client-timezone": LOCALE.timeZone,
  "x-client-locale": LOCALE.locale,
})

function timeoutSignal(ms, signal) {
  const list = []
  if (Number.isFinite(ms) && ms > 0) list.push(AbortSignal.timeout(ms))
  if (signal) list.push(signal)
  if (list.length === 0) return undefined
  if (list.length === 1) return list[0]
  return AbortSignal.any(list)
}

// bodyTimeout=true：总超时覆盖到响应体读完（AbortSignal.timeout 一直挂在 fetch 上）。
// bodyTimeout=false：超时只覆盖「等到响应头」，拿到 Response 后立即清掉计时器；
// 流式响应体由 relay 的空闲看门狗（120s 无 data: 才断）盯着，不会被 600s 总时长硬切。
async function fetchWithDeadline(fetchImpl, url, init, { timeout, signal, bodyTimeout = true } = {}) {
  if (bodyTimeout) return fetchImpl(url, { ...init, signal: timeoutSignal(timeout, signal) })
  const controller = new AbortController()
  const onAbort = () => controller.abort(signal?.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  let timer = null
  if (Number.isFinite(timeout) && timeout > 0) {
    timer = setTimeout(() => controller.abort(new DOMException("等待响应头超时", "TimeoutError")), timeout)
    timer.unref?.()
  }
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal })
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function readJson(res) {
  let text = ""
  try {
    text = await res.text()
  } catch {
  }
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  return { status: res.status, text, data }
}

export function createClient({ fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("createClient 需要 fetch")

  async function request(path, {
    method = "GET",
    token = "",
    session = "",
    body,
    rawBody,
    headers,
    accept,
    appHeaders = true,
    timeout = REQUEST_TIMEOUT_MS,
    signal,
    bodyTimeout = true,
  } = {}) {
    const h = new Headers()
    if (!h.has("user-agent")) h.set("user-agent", USER_AGENT)
    if (appHeaders) {
      for (const [key, value] of Object.entries(APP_HEADERS)) h.set(key, value)
    }
    if (token) h.set("authorization", `Bearer ${token}`)
    if (session) h.set("x-session-id", session)
    if (accept) h.set("accept", accept)
    for (const [key, value] of Object.entries(headers ?? {})) h.set(key, value)

    let payload
    if (rawBody !== undefined) {
      payload = rawBody
      if (!h.has("content-type")) h.set("content-type", "application/json")
    } else if (body !== undefined) {
      payload = JSON.stringify(body)
      if (!h.has("content-type")) h.set("content-type", "application/json")
    }

    return fetchWithDeadline(fetchImpl, `${ORIGIN}${path}`, {
      method,
      headers: h,
      body: payload,
    }, { timeout, signal, bodyTimeout })
  }

  return {
    async deviceStart() {
      return readJson(await request("/auth/github/device", { method: "POST", body: {}, appHeaders: false }))
    },

    async deviceToken(sessionId, { signal } = {}) {
      return readJson(await request("/auth/token", {
        method: "POST",
        body: { session_id: sessionId },
        appHeaders: false,
        signal,
      }))
    },

    async me(token, { signal } = {}) {
      return readJson(await request("/me", { token, appHeaders: false, signal }))
    },

    async clientVersion(token, { signal } = {}) {
      return readJson(await request("/client-version", {
        token,
        headers: { "x-freepi-cost-exp": "1" },
        appHeaders: false,
        signal,
        timeout: 5_000,
      }))
    },

    async consent(sessionId, consentVersion = CONSENT_VERSION, { signal } = {}) {
      return readJson(await request("/auth/consent", {
        method: "POST",
        body: { session_id: sessionId, consent_version: consentVersion },
        appHeaders: false,
        signal,
        timeout: 15_000,
      }))
    },

    // “Connect this terminal”：用浏览器已登录的 freepi.ai 会话换取 API JWT，无需 GitHub 设备码。
    async connectStart({ consentVersion = CONSENT_VERSION, client = {} } = {}) {
      return readJson(await request("/auth/connect/start", {
        method: "POST",
        body: { consent_version: consentVersion, client },
        appHeaders: false,
        timeout: 15_000,
      }))
    },

    async connectPoll(sessionId, pollSecret, { signal } = {}) {
      return readJson(await request("/auth/connect/poll", {
        method: "POST",
        body: { session_id: sessionId, poll_secret: pollSecret },
        appHeaders: false,
        timeout: 120_000,
        signal,
      }))
    },

    // 仅在已拿到浏览器 __session Cookie（如 CDP）时静默调用，等价于在 /connect 页面点 Connect。
    async connectApprove({ connectToken, cookie, signal } = {}) {
      const h = new Headers({
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
        "content-type": "application/json",
        accept: "application/json",
        origin: BROWSER_ORIGIN,
        referer: `${BROWSER_ORIGIN}/connect`,
      })
      if (cookie) h.set("cookie", cookie)
      try {
        const res = await fetchImpl(`${BROWSER_ORIGIN}/api/connect`, {
          method: "POST",
          headers: h,
          body: JSON.stringify({ token: connectToken, decision: "approve" }),
          signal: timeoutSignal(15_000, signal),
        })
        return readJson(res)
      } catch (error) {
        return { status: 0, text: "", data: null, error }
      }
    },

    async adsNext(token, session, slot, { signal, turnId } = {}) {
      return readJson(await request(`/ads/next?slot=${encodeURIComponent(slot)}`, {
        token,
        session,
        headers: turnId ? { "x-turn-id": turnId } : undefined,
        signal,
        timeout: 5_000,
      }))
    },

    async adsImpression(token, session, ad, { signal, impFired = false } = {}) {
      return readJson(await request("/ads/impression", {
        method: "POST",
        token,
        session,
        body: {
          ad_id: ad?.ad_id,
          click_token: ad?.click_token,
          ...(impFired ? { imp_fired: true } : {}),
        },
        appHeaders: false,
        signal,
        timeout: 5_000,
      }))
    },

    async sessionReset(token, { signal } = {}) {
      return readJson(await request("/session/reset", {
        method: "POST",
        token,
        appHeaders: false,
        signal,
        timeout: 5_000,
      }))
    },

    async chat({ token, bodyText, stream, signal, headers, timeout = CHAT_TIMEOUT_MS }) {
      return request("/v1/chat/completions", {
        method: "POST",
        token,
        rawBody: bodyText,
        accept: stream ? "text/event-stream" : "application/json",
        headers,
        appHeaders: false,
        timeout,
        signal,
        // 流式：600s 总超时只覆盖到响应头，响应体交给 relay 的 120s 空闲看门狗
        bodyTimeout: !stream,
      })
    },

    // 官方 Inference API（OpenAI 兼容）：用 freepi.ai/dashboard/api 签发的 API key，不发送 CLI 专有头。
    async inferenceModels(apiKey, { signal } = {}) {
      try {
        const res = await fetchImpl(`${INFERENCE_ORIGIN}/v1/models`, {
          headers: { authorization: `Bearer ${apiKey}`, accept: "application/json", "user-agent": USER_AGENT },
          signal: timeoutSignal(REQUEST_TIMEOUT_MS, signal),
        })
        return readJson(res)
      } catch (error) {
        return { status: 0, text: "", data: null, error }
      }
    },

    // 返回原始 fetch Response：流式时绝对不能先 res.text()（会把整条 SSE 缓冲完再交出去）。
    async inferenceChat({ apiKey, bodyText, stream, signal, timeout = CHAT_TIMEOUT_MS }) {
      const h = new Headers({
        authorization: `Bearer ${apiKey}`,
        "content-type": "application/json",
        accept: stream ? "text/event-stream" : "application/json",
        "user-agent": USER_AGENT,
      })
      return fetchWithDeadline(fetchImpl, `${INFERENCE_ORIGIN}/v1/chat/completions`, {
        method: "POST",
        headers: h,
        body: bodyText,
      }, { timeout, signal, bodyTimeout: !stream })
    },
  }
}
