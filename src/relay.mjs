import { API_KEY_DASHBOARD, CLIENT_VERSION, INFERENCE_ORIGIN, PROVIDER, modelsForProvider, stripModelPrefix } from "./provider.mjs"
import { CODES, asApiError, codeOfBody, errorResponse, messageOfBody } from "./errors.mjs"
import { envApiKey, isApiKeyToken, sessionIdOf, tokenOf } from "./auth.mjs"
import { newTurnId } from "./ids.mjs"
import { effectiveClientVersion, enterRequest, exitRequest } from "./state.mjs"
import { DSH_CLIENT, DSH_VERSION } from "./dsh-bar.mjs"

const MODELS_PATH = /\/models\/?$/u
const CHAT_PATH = /\/chat\/completions\/?$/u
const MAX_RETRY_WAIT_MS = 2_000
// 连接层失败（fetch 直接抛错：ECONNRESET / ECONNREFUSED / socket hang up 等）时的有限重试。
// 实测 2026-12-30 12:16:36–12:17:05 api.freepi.ai 建连阶段连续 RST（4 次请求各 5–10s 后
// ECONNRESET），12:19 自愈 —— 站点侧 30–60 秒的窗口性断连，不重试就把瞬时抖动放大成整轮失败。
// 旧实现「POST 一律不重试」是怕重发撞单并发 concurrent_session；这里重试前先 sessionReset
// 清掉可能被半开请求占住的账号会话，且最多补 2 次、总退避 2.8s，重新收到 HTTP 响应即止。
const NET_RETRY_WAIT_MS = [800, 2_000]
const STREAM_IDLE_MS = 120_000

const ACCOUNT_RETRY_CODES = new Set([
  "model_requires_credits",
  "premium_allowance",
  "reward_required",
])

function parseErrorBody(text) {
  let data = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = null
  }
  return {
    data,
    code: codeOfBody(data),
    message: (messageOfBody(data) || String(text ?? "")).slice(0, 300),
  }
}

// 重建 body 的通用头清洗：删掉一切描述「旧字节」的头。
function plainHeaders(headers) {
  const h = new Headers(headers)
  h.delete("content-encoding")
  h.delete("content-length")
  h.delete("transfer-encoding")
  return h
}

function responseFrom(status, text, headers) {
  const h = new Headers(headers)
  // body 已 .text() 解码；保留上游的 content-encoding/length 会让下游按 gzip 解明文。
  h.delete("content-encoding")
  h.delete("content-length")
  h.delete("transfer-encoding")
  h.set("content-type", headers?.get?.("content-type") || "application/json; charset=utf-8")
  return new Response(text, { status, headers: h })
}

// 200 但 body 是错误信封（new-api 栈对 stream 请求回 JSON 错误的常态防御）。
function errorEnvelopeOf(parsed) {
  const data = parsed?.data
  if (!data || typeof data !== "object") return null
  if (data.error) return data.error
  if (parsed.code && !Array.isArray(data.choices)) return { message: parsed.message, code: parsed.code }
  return null
}

// 流式空闲看门狗：逐块透传（不缓冲不改写），仅旁路监测真实 data: 间隔；
// 空闲超阈值则取消上游并让流报错，避免首字节后挂死等满总超时。
function watchStream(res, { idleMs = STREAM_IDLE_MS, now = () => Date.now() } = {}) {
  const body = res.body
  if (!body || typeof body.getReader !== "function") return res
  const reader = body.getReader()
  const decoder = new TextDecoder()
  // R19-B6：SSE 行常被 TCP 分块切成 "da" + "ta: ..."，逐块独立匹配会漏判 → 正常流被当空闲杀掉。
  // 保留上一块尾部 4 字节与本块拼接后再匹配（只需覆盖 "data:" 被切开的边界）。
  let carry = ""
  let last = now()
  let settled = false
  let idleFired = false
  const timer = setInterval(() => {
    if (settled) return
    if (now() - last > idleMs) {
      idleFired = true
      settled = true
      clearInterval(timer)
      reader.cancel()?.catch?.(() => {})
    }
  }, Math.max(1, Math.min(idleMs, 1_000)))
  if (typeof timer.unref === "function") timer.unref()
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await reader.read()
        if (idleFired) {
          settled = true
          clearInterval(timer)
          controller.error(new Error(`free-pi 流式空闲超过 ${(idleMs / 1000).toFixed(1)}s，已中断`))
          return
        }
        if (done) {
          settled = true
          clearInterval(timer)
          controller.close()
          return
        }
        // 只认真实 data: 行续期；keepalive 注释（": ping"）不续期，避免挂死被心跳掩盖。
        {
          const text = carry + decoder.decode(value, { stream: true })
          if (/(^|\n)data:/u.test(text)) last = now()
          carry = text.slice(-4)
        }
        controller.enqueue(value)
      } catch (error) {
        settled = true
        clearInterval(timer)
        controller.error(error)
      }
    },
    cancel(reason) {
      settled = true
      clearInterval(timer)
      reader.cancel(reason)?.catch?.(() => {})
    },
  })
  // R19-B2：res.body 是 fetch 已解压的字节，原样带出 content-encoding 会让下游再解压一次
  // （gzip 的 SSE 直接整条流不可解析）；content-length 同样已失效。
  return new Response(stream, { status: res.status, headers: plainHeaders(res.headers) })
}

function modelsResponse(models = modelsForProvider()) {
  const data = Object.values(models).map((m) => ({
    id: m.id,
    object: "model",
    created: 0,
    owned_by: PROVIDER,
    name: m.name,
  }))
  return new Response(JSON.stringify({ object: "list", data }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

async function readRequestBody(input, init) {
  const body = init?.body
  if (typeof body === "string") return body
  if (body instanceof Uint8Array) return new TextDecoder().decode(body)
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
  if (body && typeof body.getReader === "function") return await new Response(body).text()
  if (input instanceof Request) return await input.text()
  return ""
}

// free-pi-cli 的 provider 声明 `compat.supportsDeveloperRole: false`：开发角色要按
// 系统角色发送；OpenAI SDK 常见的 max_completion_tokens 上游也不认，要改成 max_tokens。
// 不归一化时，系统提示和推理预算会被上游忽略，agent 就表现为“读不懂上下文、乱回复”。
export function normalizeChatBody(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return body
  let changed = false
  const messages = body.messages.map((msg) => {
    if (!msg || typeof msg !== "object") return msg
    let next = msg
    if (String(msg.role ?? "").toLowerCase() === "developer") {
      next = { ...next, role: "system" }
      changed = true
    }
    if (next.role === "assistant" && next.tool_calls !== undefined) {
      const content = typeof next.content === "string" ? next.content : ""
      if (!content.trim()) {
        next = { ...next, content: " " }
        changed = true
      }
    }
    if (typeof next.reasoning_content === "string" && next.reasoning_content) {
      const { reasoning_content, ...rest } = next
      next = typeof rest.reasoning === "string" && rest.reasoning
        ? rest
        : { ...rest, reasoning: reasoning_content }
      changed = true
    }
    return next
  })
  const out = changed ? { ...body, messages } : { ...body }
  if (out.max_completion_tokens !== undefined) {
    if (out.max_tokens === undefined) out.max_tokens = out.max_completion_tokens
    delete out.max_completion_tokens
    changed = true
  }
  return changed ? out : body
}

// 只在账号 tier 拒绝图片输入时摘掉「图片」片段，只留文本 —— 降级路径。
// 返回新 body（不改入参）与被摘掉的片段数；没有可摘的就 changed=false。
// 只认图片类型：audio/video 与本降级无关，一并摘掉会悄悄改变用户请求（审计 R17-4）。
const IMAGE_PART_TYPES = new Set(["image_url", "image", "input_image"])

function partIsImage(part) {
  if (!part || typeof part !== "object") return false
  const type = String(part.type ?? "").toLowerCase()
  // 有 type 就严格按 type 判，别再按「带某个键」猜——工具结果/输出结构里也可能出现同名字段。
  if (type) return IMAGE_PART_TYPES.has(type)
  // 老式 OpenAI 结构：没有 type，但顶层带 image_url / input_image 字段
  return Object.keys(part).some((k) => IMAGE_PART_TYPES.has(k.toLowerCase()))
}

export function stripImageParts(body) {
  if (!body || typeof body !== "object" || !Array.isArray(body.messages)) {
    return { changed: false, body, dropped: 0 }
  }
  let dropped = 0
  const messages = body.messages.map((msg) => {
    if (!msg || typeof msg !== "object" || !Array.isArray(msg.content)) return msg
    // 只动用户轮：图片由用户发来，历史里的 assistant/tool 片段按原样保留。
    if (msg.role && String(msg.role).toLowerCase() !== "user") return msg
    const kept = msg.content.filter((part) => {
      if (partIsImage(part)) { dropped += 1; return false }
      return true
    })
    if (kept.length === msg.content.length) return msg
    if (kept.length === 0) {
      // 整条只剩图片：留一句占位文本，避免上游收到空 content
      return { ...msg, content: "[图片已省略：当前账号不支持图片输入]" }
    }
    // 只剩纯文本片段时压成字符串，兼容只认字符串的上游
    const allText = kept.every((p) => typeof p === "string" || p?.type === "text")
    if (allText) {
      const text = kept.map((p) => (typeof p === "string" ? p : String(p.text ?? ""))).filter(Boolean).join("\n")
      return { ...msg, content: text }
    }
    return { ...msg, content: kept }
  })
  if (dropped === 0) return { changed: false, body, dropped: 0 }
  return { changed: true, body: { ...body, messages }, dropped }
}

function retryAfterMs(headers, fallback = 0) {
  const raw = headers?.get?.("retry-after")
  if (!raw) return fallback
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000))
  const at = Date.parse(raw)
  return Number.isNaN(at) ? fallback : Math.max(0, at - Date.now())
}

function bodyRetryAfter(data) {
  const seconds = Number(data?.retry_after_seconds ?? data?.retry_after)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1, Math.round(seconds))
  const at = data?.clears_at ?? data?.refill_at
  if (typeof at === "string") {
    const ms = Date.parse(at)
    if (!Number.isNaN(ms)) return Math.max(1, Math.round((ms - Date.now()) / 1000))
  }
  return undefined
}

function bodyFingerprint(text) {
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${text.length}:${(hash >>> 0).toString(36)}`
}

// 官方 Inference API（OpenAI 兼容）转发：只带 Bearer API key，不刷广告、不签到、不发 CLI 专有头。
// client.inferenceChat 返回原始 fetch Response：流式时直接透传（绝不整段 res.text() 缓冲），
// 只有非流式 / 非 200 才读 body 做错误归一。
async function sendWithApiKey({ client, apiKey, bodyText, stream, signal, sleepImpl }) {
  let res
  let netRetries = 0
  for (;;) {
    try {
      res = await client.inferenceChat({ apiKey, bodyText, stream, signal })
      break
    } catch (error) {
      const err = asApiError(error)
      if (signal?.aborted) return errorResponse(499, CODES.clientCanceled, "客户端已取消请求")
      if (err.status === 504) return errorResponse(504, CODES.upstreamTimeout, `等待 FreePi Inference API 超时：${err.message}`)
      if (netRetries < NET_RETRY_WAIT_MS.length) {
        await sleepImpl(NET_RETRY_WAIT_MS[netRetries])
        netRetries += 1
        continue
      }
      return errorResponse(
        503,
        CODES.upstreamUnavailable,
        `连接 FreePi Inference API 失败${netRetries ? `（已重试 ${netRetries} 次）` : ""}：${err.message}`,
      )
    }
  }

  const ctype = String(res.headers?.get?.("content-type") ?? "")
  if (res.status === 200) {
    if (stream) return watchStream(res)
    const text = await res.text().catch(() => "")
    if (/json/iu.test(ctype) && text.trimStart().startsWith("{")) {
      const envelope = errorEnvelopeOf(parseErrorBody(text))
      if (envelope) {
        return errorResponse(502, CODES.upstreamError, `FreePi Inference API 返回错误信封：${envelope.message || text.slice(0, 200)}`)
      }
    }
    return responseFrom(200, text, res.headers)
  }

  const text = await res.text().catch(() => "")
  const { message } = parseErrorBody(text)
  if (res.status === 401 || res.status === 403) {
    return errorResponse(401, CODES.sessionExpired, `FreePi API key 无效或已过期，请到 ${API_KEY_DASHBOARD} 重新生成${message ? `（${message}）` : ""}`)
  }
  return responseFrom(res.status, text, res.headers)
}

export function createRelay({
  getAuth,
  client,
  adKeeper,
  catalogReader,
  dshBar,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  retryDelayMs = 600,
  maxAttempts = 4,
  streamIdleMs = STREAM_IDLE_MS,
  now = () => Date.now(),
} = {}) {
  if (typeof getAuth !== "function") throw new Error("createRelay 需要 getAuth")
  if (!client) throw new Error("createRelay 需要 client")

  async function sendWithRetry({ auth, token, body, bodyText, model, stream, signal, turnId }) {
    const sessionId = adKeeper?.sessionFor(auth) || sessionIdOf(auth, token)
    // 优先走官方 DSH 广告条协议：用本机安装密钥 + /dsh/frame/beat 心跳换取官方客户端身份。
    // 任何一步失败都静默回退到原有 JWT 路径，保证旧环境行为不变。
    let chatToken = token
    let useDshBar = false
    if (dshBar && !isApiKeyToken(token)) {
      try {
        chatToken = await dshBar.ensure({ getAuth })
        useDshBar = true
      } catch {
      }
    }
    const buildJwtHeaders = () => ({
      "x-session-id": sessionId,
      "x-client-version": effectiveClientVersion(CLIENT_VERSION),
      "x-ad-context": "none",
      "x-turn-id": turnId || newTurnId(),
    })
    let headers = useDshBar
      ? {
        "x-freepi-client": DSH_CLIENT,
        "x-freepi-client-version": DSH_VERSION,
        "x-session-id": sessionId,
        "x-turn-id": turnId || newTurnId(),
      }
      : buildJwtHeaders()
    let dshFallback = false
    // 图片降级：账号 tier 不支持图片时，把图片片段摘掉按纯文本重发一次（见下方 403 分支）。
    let currentBody = body
    let imageStripped = false
    let imagesDropped = 0
    let last = null
    let adsRetried = false
    let resets = 0
    let attempts = 0
    let unofficialRetries = 0
    let netRetries = 0

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let res
      try {
        res = await client.chat({ token: chatToken, bodyText, stream, signal, headers })
      } catch (error) {
        const err = asApiError(error)
        if (signal?.aborted) {
          return errorResponse(499, CODES.clientCanceled, "客户端已取消请求")
        }
        if (err.status === 504) {
          return errorResponse(504, CODES.upstreamTimeout, `等待 free-pi 超时：${err.message}`)
        }
        // 连接层错误（没收到任何 HTTP 响应）：sessionReset 后有限重试；重试用尽才落 503 交宿主。
        if (netRetries < NET_RETRY_WAIT_MS.length && attempt < maxAttempts) {
          await sleepImpl(NET_RETRY_WAIT_MS[netRetries])
          netRetries += 1
          try {
            await client.sessionReset(token)
          } catch {
          }
          attempt -= 1
          continue
        }
        return errorResponse(
          503,
          CODES.upstreamUnavailable,
          `连接 free-pi 失败${netRetries ? `（已重试 ${netRetries} 次）` : ""}：${err.message}`,
        )
      }

      if (res.status === 200) {
        const ctype = res.headers?.get?.("content-type") || ""
        if (stream && !/event-stream/iu.test(ctype)) {
          // 200 + 非 SSE：解 body 归一业务码，错误信封不能当流透传（A1）。
          const text200 = await res.text().catch(() => "")
          const envelope = errorEnvelopeOf(parseErrorBody(text200))
          if (envelope) {
            return errorResponse(
              Number(envelope.status) || 502,
              CODES.upstreamError,
              `free-pi 返回错误信封：${envelope.message || text200.slice(0, 200)}`,
            )
          }
          return responseFrom(200, text200, res.headers)
        }
        if (stream) return watchStream(res, { idleMs: streamIdleMs, now })
        // R19-B3：非流式 200 + JSON 错误信封，原样交回等于把错误当回答。
        // R19-B23：非流式请求却拿到 text/event-stream，宿主按 JSON 解析必失败。
        if (/event-stream/iu.test(ctype)) {
          const sseText = await res.text().catch(() => "")
          return errorResponse(
            502,
            CODES.upstreamError,
            `free-pi 对非流式请求回了 SSE 流（无法解析）：${sseText.slice(0, 200)}`,
          )
        }
        if (/json/iu.test(ctype)) {
          const jsonText = await res.text().catch(() => "")
          const envelope = errorEnvelopeOf(parseErrorBody(jsonText))
          if (envelope) {
            return errorResponse(
              Number(envelope.status) || 502,
              CODES.upstreamError,
              `free-pi 返回错误信封：${envelope.message || jsonText.slice(0, 200)}`,
            )
          }
          return responseFrom(200, jsonText, res.headers)
        }
        return res
      }

      const text = await res.text().catch(() => "")
      const parsed = parseErrorBody(text)
      const { code, message } = parsed
      attempts = attempt
      last = { status: res.status, text, code, message, headers: res.headers, data: parsed.data }

      // 上游开始限制非官方客户端直连 api.freepi.ai（503 + "unofficial Freepi client"）。
      // 不再按 426 锁号一小时：若已配置 FREEPI_API_KEY，立刻改走官方 inference.freepi.ai；
      // 否则给出明确的 API key 指引并把账号保留为 kept，避免路由器把整个账号判死。
      // 上游灰度节点 / 每分钟 10 次推理的限流窗口会临时拒绝非官方客户端（426/503/429 + "unofficial Freepi client"
      // 或 "Up to 10 inference requests per minute"）；拒绝发生在推理前， pacing 重试换节点，不要一次就锁号一小时。
      const rateWindow = /unofficial freepi client|use freepi from your own tool|inference\.freepi\.ai|10 inference requests per minute/iu.test(message)
      if ((res.status === 426 || res.status === 503 || res.status === 429) && rateWindow) {
        const apiKey = envApiKey()
        if (apiKey) return sendWithApiKey({ client, apiKey, bodyText, stream, signal, sleepImpl })
        if (unofficialRetries < 4) {
          headers["x-turn-id"] = newTurnId()
          await sleepImpl([5_000, 12_000, 20_000, 25_000][unofficialRetries])
          unofficialRetries += 1
          attempt -= 1
          continue
        }
        return errorResponse(
          res.status === 429 ? 429 : 503,
          res.status === 429 ? CODES.rateLimited : CODES.upstreamUnavailable,
          `FreePi 短时限流/灰度拒绝非官方客户端直连 api.freepi.ai（已尝试 ${unofficialRetries + 1} 次）：`
            + `请稍后再试，或到 ${API_KEY_DASHBOARD} 生成免费 API key，用「粘贴 Bearer token / API key」重新登录，`
            + `或设置环境变量 FREEPI_API_KEY（上游原文：${message.slice(0, 180)}）`,
          { "retry-after": "60", "X-Magpie-Sign-In": "kept" },
        )
      }

      if (res.status === 426 || code === "upgrade_required") {
        return errorResponse(
          503,
          CODES.upstreamUnavailable,
          `free-pi 要求更新客户端版本（插件按 ${effectiveClientVersion(CLIENT_VERSION)} 发送 x-client-version）：`
            + `${message || "请更新 FreePi"}`,
          { "retry-after": res.headers?.get("retry-after") || "3600" },
        )
      }

      if (res.status === 401) {
        // DSH 身份被拒（安装密钥失效 / 网关不认 fpi_ 密钥）不代表 JWT 失效：
        // 先回退到 JWT 身份重发一次，仍 401 才报 session_expired，避免把有效账号标成过期。
        if (useDshBar && !dshFallback && attempt < maxAttempts) {
          dshFallback = true
          useDshBar = false
          chatToken = token
          headers = buildJwtHeaders()
          continue
        }
        return errorResponse(
          401,
          CODES.sessionExpired,
          `free-pi 登录已失效，请重新登录${message ? `（${message}）` : ""}`,
        )
      }

      if (code === "consent_required") {
        return errorResponse(
          401,
          CODES.sessionExpired,
          `free-pi 要求重新同意条款，请重新登录：${message || "consent_required"}`,
        )
      }

      // 审计 R17-5：这一支原来不看状态码，任何 message 里出现 "contact support" 的响应（含 5xx 抖动）
      // 都会被当成账号被审核 → 429 + retry-after 3600，把一次可恢复的抖动写成一天不可用。
      // 只有 403/429 这种带业务码的终局响应才算账号状态问题，其余按原状态透传。
      const reviewStatus = res.status === 403 || res.status === 429
      if ((code === "account_review" || /account is under review/iu.test(message)) && reviewStatus) {
        // 上游风控终局：账号被审核，重登/重试都过不去。明说「额度不足」触发路由器的 brokeWords，
        // 避免被当 rate-limited 反复重试；signIn 保持 kept（凭据没坏，是账号状态问题）。
        return errorResponse(
          429,
          CODES.rateLimited,
          `free-pi 账号${auth?.accountId ? ` ${auth.accountId}` : ""} 正在审核中，额度不足（余额暂不可用）：`
            + `${message || "account_review"}；请换账号，不是限流`,
          { "retry-after": "3600", "X-Magpie-Sign-In": "kept" },
        )
      }

      if (res.status === 403 && /image input is not available/iu.test(message)) {
        // 账号 tier 不支持图片。旧行为：直接 429「正在尝试其他账号」——但本机只有这一个账号，
        // 宿主只会把同一个带图请求再打一次，于是每轮都撞同一面墙（sentinel 实测 freepi 80/120 错、
        // 样例全是这行文案）。真实可用的语义是：把图片从 messages 里摘掉、按纯文本重发一次，
        // 让用户至少拿到文字回答；只有摘图后仍失败才如实报错。
        const stripped = stripImageParts(currentBody)
        if (stripped.changed && !imageStripped && attempt < maxAttempts) {
          imageStripped = true
          currentBody = stripped.body
          bodyText = JSON.stringify(currentBody)
          imagesDropped = stripped.dropped
          continue
        }
        // 审计 R17-6：这是确定性的「这次请求的图片不被支持」，不是限流。原来回 429 会让宿主把同一个
        // 带图请求继续重打（本机只有一个账号，重试必然撞同一面墙）。400 是请求级错误：宿主不重试、
        // 也不会把模型搁置，用户看到的就是真实原因。
        return errorResponse(
          400,
          CODES.invalidRequest,
          `free-pi 账号${auth?.accountId ? ` ${auth.accountId}` : ""} 不支持 ${model} 的图片输入（不是限流）：`
            + `${message}${imagesDropped ? `；已去掉 ${imagesDropped} 个图片片段重发仍失败` : ""}`,
        )
      }

      if (res.status === 403 && ACCOUNT_RETRY_CODES.has(code)) {
        // 审计 R17-6：模型级终局（该模型需要购买 credits / 需要奖励额度）。按契约用 403 + kept：
        // 只搁置这一个模型、账号保持登录，宿主不会把它当限流反复重打。
        return errorResponse(
          403,
          CODES.invalidRequest,
          `free-pi 账号${auth?.accountId ? ` ${auth.accountId}` : ""} 不能用 ${model}（不是限流，账号凭据正常）：`
            + `${message || "该模型需要购买 credits"}；换一个模型即可`,
          { "X-Magpie-Sign-In": "kept" },
        )
      }

      if (res.status === 402 && code !== "ads_required") {
        return errorResponse(
          429,
          CODES.rateLimited,
          `free-pi 免费额度已用尽${message ? `：${message}` : ""}`,
          { "retry-after": String(bodyRetryAfter(parsed.data) ?? 60) },
        )
      }

      const concurrent = res.status === 429 && code === "concurrent"
      const sessionStuck = (res.status === 409 || res.status === 429) && code === "concurrent_session"
      const adsRequired = (res.status === 402 || res.status === 403 || res.status === 429)
        && code === "ads_required"

      if (!concurrent && !sessionStuck && !adsRequired) {
        // R19-B7：「429 恒带 Retry-After」是硬门。上游不给头时按 body 的 retry_after/clears_at 补，
        // 都没有才落 60s 兜底。
        if (res.status === 429 && !res.headers?.get("retry-after")) {
          const h = plainHeaders(res.headers)
          h.set("retry-after", String(Math.max(1, Math.ceil(retryAfterMs(res.headers, bodyRetryAfter(parsed.data) ?? 60) / 1000))))
          return responseFrom(res.status, text, h)
        }
        return responseFrom(res.status, text, res.headers)
      }

      if (sessionStuck) {
        if (resets >= 2 || attempt === maxAttempts) break
        resets += 1
        try {
          await client.sessionReset(token)
        } catch {
        }
        await sleepImpl(Math.min(retryAfterMs(res.headers, retryDelayMs), MAX_RETRY_WAIT_MS))
        continue
      }

      if (concurrent) {
        if (attempt === maxAttempts) break
        const hinted = retryAfterMs(res.headers, 0)
        if (hinted > MAX_RETRY_WAIT_MS) break
        await sleepImpl(hinted || retryDelayMs * attempt)
        continue
      }

      if (adsRequired) {
        if (adsRetried || attempt === maxAttempts) break
        adsRetried = true
        if (useDshBar) {
          try {
            chatToken = await dshBar.ensure({ getAuth, force: true })
          } catch {
          }
        } else {
          try {
            await adKeeper?.force(auth)
          } catch {
          }
        }
        await sleepImpl(retryDelayMs)
        continue
      }
    }

    if (last) {
      if (last.code === "concurrent" || last.code === "concurrent_session") {
        return errorResponse(
          429,
          CODES.rateLimited,
          `free-pi 同一账号同时只允许一个请求；已尝试 ${attempts} 次仍被占用`
            + `${last.message ? `（${last.message}）` : ""}`,
          { "retry-after": last.headers?.get("retry-after") || "2" },
        )
      }
      if (last.code === "ads_required") {
        return errorResponse(
          429,
          CODES.rateLimited,
          `free-pi 要求先看完广告；插件已补刷但仍未通过${last.message ? `（${last.message}）` : ""}`,
          { "retry-after": "5" },
        )
      }
      return responseFrom(last.status, last.text, last.headers)
    }

    return errorResponse(503, CODES.upstreamUnavailable, "free-pi 没有返回响应")
  }

  return async function relayFetch(input, init) {
    let auth
    try {
      auth = await getAuth()
    } catch (error) {
      return errorResponse(503, CODES.upstreamUnavailable, `读取 free-pi 登录态失败：${error?.message ?? error}`)
    }

    const token = tokenOf(auth)
    if (!token) return errorResponse(401, CODES.signInRequired, "还没有登录 free-pi")

    const apiKeyMode = isApiKeyToken(token) || auth?.metadata?.mode === "api_key"
    const apiKey = apiKeyMode ? token : envApiKey()

    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : (input?.url ?? "")
    const method = String(init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase()
    const path = String(url).split("?")[0]

    if (MODELS_PATH.test(path) && method === "GET") {
      const models = catalogReader ? await catalogReader.read(auth).catch(() => null) : null
      return modelsResponse(models && Object.keys(models).length > 0 ? models : modelsForProvider())
    }

    if (!CHAT_PATH.test(path) || method !== "POST") {
      return errorResponse(
        501,
        CODES.notImplemented,
        `该端点没有实现：${method} ${url}。本插件只提供 /chat/completions 与 /models。`,
      )
    }

    const text = await readRequestBody(input, init)
    let body
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      return errorResponse(400, CODES.invalidRequest, `请求体不是合法 JSON：${String(text).slice(0, 200)}`)
    }

    const rawModel = body?.model
    const requested = String(rawModel ?? "").trim()
    const model = stripModelPrefix(requested)
    if (!model) return errorResponse(400, CODES.invalidRequest, "请求里没有 model")
    if (rawModel !== model) body.model = model
    body = normalizeChatBody(body)
    // 必须发送归一化后的 body：无 freepi/ 前缀时 (rawModel === model) 直接发原始 text
    // 会绕过 developer→system / max_completion_tokens→max_tokens 等修正。
    const bodyText = JSON.stringify(body)

    const stream = body.stream === true
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)

    if (apiKeyMode || apiKey) {
      return sendWithApiKey({ client, apiKey, bodyText, stream, signal, sleepImpl })
    }

    const messages = Array.isArray(body?.messages) ? body.messages : []
    const lastRole = String(messages[messages.length - 1]?.role ?? "")
    const userTurn = messages.length === 0 || lastRole === "user"

    let turnId = ""
    if (adKeeper) {
      try {
        turnId = userTurn
          ? await adKeeper.noteUserTurn(auth, { fingerprint: bodyFingerprint(bodyText) })
          : adKeeper.turnIdFor(auth)
      } catch {
      }
    }
    if (!turnId) turnId = newTurnId()

    enterRequest()
    try {
      return await sendWithRetry({ auth, token, body, bodyText, model, stream, signal, turnId })
    } catch (error) {
      const err = asApiError(error)
      return errorResponse(err.status || 502, err.code || CODES.upstreamError, err.message)
    } finally {
      exitRequest()
    }
  }
}
