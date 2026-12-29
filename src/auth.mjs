import { API_KEY_DASHBOARD, BROWSER_ORIGIN, CLIENT_VERSION, CONSENT_VERSION, INFERENCE_ORIGIN, ORIGIN } from "./provider.mjs"
import { ApiError, CODES, detailOf, upstreamFailure } from "./errors.mjs"

export function isJwtToken(raw) {
  const token = normalizeToken(raw)
  const parts = token.split(".")
  if (parts.length !== 3 || parts[1].length < 10) return false
  return Boolean(jwtPayload(token))
}

export function isApiKeyToken(raw) {
  const token = normalizeToken(raw)
  return !token.startsWith("v1.") && !isJwtToken(token) && token.length >= 20
}

export function envApiKey(env = process.env) {
  for (const key of ["FREEPI_API_KEY", "FREEPI_INFERENCE_API_KEY"]) {
    const value = normalizeToken(env[key])
    if (isApiKeyToken(value)) return value
  }
  return ""
}

export function tokenOf(auth) {
  return String(auth?.access || auth?.key || "").trim()
}

export function normalizeToken(raw) {
  return String(raw ?? "").trim().replace(/^Bearer\s+/iu, "")
}

export function jwtPayload(token) {
  const parts = String(token ?? "").trim().split(".")
  if (parts.length < 2) return null
  try {
    const b64 = parts[1].replace(/-/gu, "+").replace(/_/gu, "/")
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4)
    const bin = atob(padded)
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0))
    const data = JSON.parse(new TextDecoder().decode(bytes))
    return data && typeof data === "object" ? data : null
  } catch {
    return null
  }
}

export function uidOf(auth, token = tokenOf(auth)) {
  return String(auth?.uid || jwtPayload(token)?.sub || "")
}

export function expiresAt(token, payload = jwtPayload(token)) {
  const exp = Number(payload?.exp)
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0
}

export function handleOf(me) {
  return String(me?.handle ?? "").trim()
}

export function sessionIdOf(auth, token = tokenOf(auth)) {
  const uid = uidOf(auth, token).replace(/-/gu, "").slice(0, 12)
  return `magpie-${uid || "anon"}`
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("登录已取消"), { name: "AbortError" }))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(Object.assign(new Error("登录已取消"), { name: "AbortError" }))
    }
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export async function submitConsent({ client, sessionId, consentVersion = CONSENT_VERSION, attempts = 4, sleepImpl = sleep, signal } = {}) {
  let lastError
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await client.consent(sessionId, consentVersion, { signal })
      if (res.status === 200 && res.data?.ok) return true
      lastError = new ApiError(`提交 free-pi 条款同意失败：HTTP ${res.status}${detailOf(res)}`, {
        status: res.status >= 500 ? 503 : 502,
        code: CODES.upstreamError,
      })
    } catch (error) {
      if (error?.name === "AbortError") throw new ApiError("登录已取消", { status: 499, code: CODES.signInRequired })
      lastError = new ApiError(`提交 free-pi 条款同意失败：${error?.message ?? error}`, {
        status: 503,
        code: CODES.upstreamUnavailable,
      })
    }
    if (i < attempts - 1) await sleepImpl(Math.min(2_000 * (i + 1), 8_000), signal)
  }
  throw lastError
}

export async function startDeviceFlow({ client }) {
  const res = await client.deviceStart()
  if (res.status !== 200 || !res.data?.session_id) {
    throw new ApiError(
      `free-pi 设备码登录发起失败：HTTP ${res.status}${detailOf(res)}`,
      { status: res.status === 429 ? 429 : 503, code: CODES.upstreamUnavailable },
    )
  }

  const d = res.data
  const sessionId = String(d.session_id)
  const intervalMs = Math.max(3, Number(d.interval) || 5) * 1000
  const expiresInMs = (Number(d.expires_in) || 15 * 60) * 1000

  return {
    sessionId,
    userCode: String(d.user_code ?? ""),
    verificationUri: String(d.verification_uri ?? ""),
    verificationUriComplete: String(d.verification_uri_complete || d.verification_uri || ""),
    intervalMs,
    expiresInMs,

    async waitForToken({ signal, sleepImpl = sleep, now = () => Date.now() } = {}) {
      const deadline = now() + expiresInMs
      let wait = intervalMs
      let networkErrors = 0

      while (now() < deadline) {
        await sleepImpl(wait, signal)
        let r
        try {
          r = await client.deviceToken(sessionId, { signal })
        } catch (error) {
          if (error?.name === "AbortError") throw new ApiError("登录已取消", { status: 499, code: CODES.signInRequired })
          networkErrors += 1
          if (networkErrors >= 3) {
            throw new ApiError(`轮询登录状态失败：${error?.message ?? error}`, {
              status: 503,
              code: CODES.upstreamUnavailable,
            })
          }
          continue
        }
        networkErrors = 0

        if (r.status === 200 && r.data?.token) return String(r.data.token)
        const code = String(r.data?.code ?? "").toLowerCase()
        if (code === "consent_required") {
          // 条款同意缺失：补提交后继续轮询（原实现未处理此状态，误报“成功但没有 token”）
          await submitConsent({ client, sessionId, consentVersion: CONSENT_VERSION, sleepImpl, signal })
          continue
        }
        // 上游在用户完成 GitHub 授权前回 200 {"status":"pending"}（没有 token、没有 code）。
        // 旧实现把「200 但没有 token」一律当成终局错误立刻抛出，授权稍慢一点就永远登不上。
        // 只要设备码还没过期就继续轮询。
        if (r.status === 200) {
          if (String(r.data?.status ?? "").toLowerCase() === "pending" || !code) continue
          throw new ApiError(`设备码登录返回成功但没有 token（响应码：${code || "空"}）${detailOf(r)}，请重新发起登录`, {
            status: 502,
            code: CODES.upstreamError,
          })
        }
        if (code === "slow_down") {
          wait += 5_000
          continue
        }
        if (code === "authorization_pending" || code === "pending") continue
        if (code === "expired_token" || code === "access_denied" || code === "invalid_grant") {
          throw new ApiError(`GitHub 授权未完成（${code}）`, { status: 401, code: CODES.signInRequired })
        }
        if (r.status === 404) {
          throw new ApiError("设备码会话已失效，请重新发起登录", { status: 401, code: CODES.signInRequired })
        }
      }
      throw new ApiError("设备码已过期，请重新发起登录", { status: 401, code: CODES.signInRequired })
    },
  }
}

/**
 * freepi.ai 网页连接登录：用浏览器已登录的 Clerk 会话换取 API JWT，不需要 GitHub 设备码。
 * 若有可读的 __session Cookie（CDP），直接静默调用 /api/connect 批准；
 * 否则打开 connect_url（带 from=dsh），用户在已登录的 freepi.ai 页面点一次 Connect。
 */
export async function startConnectFlow({ client, browserCookie = "", signal } = {}) {
  const start = await client.connectStart({
    client: { os: process.platform, cli_version: CLIENT_VERSION },
  })
  if (start.status !== 200 || !start.data?.session_id || !start.data?.poll_secret) {
    throw new ApiError(
      `freepi.ai 连接登录发起失败：HTTP ${start.status}${detailOf(start)}`,
      { status: start.status === 429 ? 429 : 503, code: CODES.upstreamUnavailable },
    )
  }

  const d = start.data
  const sessionId = String(d.session_id)
  const pollSecret = String(d.poll_secret)
  const connectToken = String(d.token ?? "")
  const intervalMs = Math.max(1, Number(d.interval) || 2) * 1000
  const expiresInMs = (Number(d.expires_in) || 30 * 60) * 1000
  let url = String(d.connect_url || `${BROWSER_ORIGIN}/connect#t=${encodeURIComponent(connectToken)}`)
  if (!/[?&]from=/.test(url)) url += `${url.includes("#") ? "&" : "?"}from=dsh`

  // Cookie 可用时静默批准；失败不阻断，仍可打开连接页让用户一键确认。
  let silent = false
  if (browserCookie && connectToken) {
    try {
      const approved = await client.connectApprove({ connectToken, cookie: browserCookie, signal })
      silent = approved.status === 200 && Boolean(approved.data?.ok)
    } catch {
      silent = false
    }
  }

  return {
    sessionId,
    pollSecret,
    url,
    confirmCode: String(d.confirm_code ?? ""),
    silent,
    expiresInMs,

    async waitForToken({ signal: pollSignal, sleepImpl = sleep, now = () => Date.now() } = {}) {
      const deadline = now() + expiresInMs
      let wait = intervalMs
      let networkErrors = 0

      while (now() < deadline) {
        if (pollSignal?.aborted) throw new ApiError("登录已取消", { status: 499, code: CODES.signInRequired })
        await sleepImpl(wait, pollSignal)
        let r
        try {
          r = await client.connectPoll(sessionId, pollSecret, { signal: pollSignal })
        } catch (error) {
          if (error?.name === "AbortError" || pollSignal?.aborted) {
            throw new ApiError("登录已取消", { status: 499, code: CODES.signInRequired })
          }
          networkErrors += 1
          if (networkErrors >= 6) {
            throw new ApiError(`轮询登录状态失败：${error?.message ?? error}`, {
              status: 503,
              code: CODES.upstreamUnavailable,
            })
          }
          await sleepImpl(Math.max(wait, 5_000), pollSignal)
          continue
        }
        networkErrors = 0

        if (r.status === 200 && r.data?.token) return String(r.data.token)
        const body = r.data ?? {}
        const code = String(body.code ?? "").toLowerCase()
        const message = String(body.message ?? "")
        if (r.status === 200 && (code === "consent_required" || body.status === "consent_required")) {
          await submitConsent({ client, sessionId, consentVersion: CONSENT_VERSION, sleepImpl, signal: pollSignal })
          continue
        }
        if (r.status === 200 && (body.status === "pending" || !code)) continue
        if (r.status === 403 && code === "consent_required") {
          await submitConsent({ client, sessionId, consentVersion: CONSENT_VERSION, sleepImpl, signal: pollSignal })
          continue
        }
        if (code === "slow_down" || Number(body.retry_after) > 0) {
          wait = Math.max(wait, Number(body.retry_after) * 1000 || wait + 5_000)
          continue
        }
        if (code === "denied" || code === "access_denied" || message === "access_denied") {
          throw new ApiError("已取消 freepi.ai 连接授权", { status: 401, code: CODES.signInRequired })
        }
        if (code === "already_used") {
          throw new ApiError("连接已完成但凭据回传丢失，请重新点击「读取浏览器登录态」", {
            status: 401,
            code: CODES.signInRequired,
          })
        }
        if (r.status === 410 || code === "expired" || message === "expired_token") {
          throw new ApiError("连接已过期，请重新点击「读取浏览器登录态」", {
            status: 401,
            code: CODES.signInRequired,
          })
        }
        if (r.status >= 500 || r.status === 429) {
          networkErrors += 1
          if (networkErrors >= 6) {
            throw upstreamFailure("连接 freepi.ai 失败", r)
          }
          continue
        }
        if (r.status === 404) {
          throw new ApiError("连接会话已失效，请重新点击「读取浏览器登录态」", {
            status: 401,
            code: CODES.signInRequired,
          })
        }
        throw new ApiError(`freepi.ai 连接登录失败：HTTP ${r.status}${detailOf(r)}`, {
          status: 502,
          code: CODES.upstreamError,
        })
      }
      throw new ApiError("连接已过期，请重新点击「读取浏览器登录态」", {
        status: 401,
        code: CODES.signInRequired,
      })
    },
  }
}

export async function completeLogin(raw, { client, adKeeper } = {}) {
  const token = normalizeToken(raw)
  if (!token) throw new ApiError("登录凭据为空", { status: 400, code: CODES.invalidRequest })

  // 官方 Inference API key（freepi.ai/dashboard/api）：不调用 CLI 的 /me，改用 /v1/models 验活。
  if (isApiKeyToken(token)) {
    let res
    try {
      res = await client.inferenceModels(token)
    } catch (error) {
      throw new ApiError(`连接 FreePi Inference API 失败：${error?.message ?? error}`, {
        status: 503,
        code: CODES.upstreamUnavailable,
      })
    }
    if (res.status === 401 || res.status === 403) {
      throw new ApiError(`FreePi API key 无效或已过期，请到 ${API_KEY_DASHBOARD} 重新生成`, {
        status: 401,
        code: CODES.sessionExpired,
      })
    }
    if (res.status !== 200 || !res.data) {
      throw upstreamFailure("读取 FreePi Inference API 模型列表失败", res)
    }
    return {
      type: "success",
      access: token,
      refresh: "",
      expires: 0,
      metadata: { site: INFERENCE_ORIGIN, mode: "api_key" },
    }
  }

  let res
  try {
    res = await client.me(token)
  } catch (error) {
    throw new ApiError(`连接 free-pi 失败：${error?.message ?? error}`, {
      status: 503,
      code: CODES.upstreamUnavailable,
    })
  }

  if (res.status === 401 || res.status === 403) {
    throw new ApiError(`free-pi token 无效或已过期，请重新登录${detailOf(res)}`, {
      status: 401,
      code: CODES.sessionExpired,
    })
  }
  if (res.status !== 200 || !res.data) {
    throw upstreamFailure("读取 free-pi 账号信息失败", res)
  }

  const me = res.data
  const payload = jwtPayload(token)
  const handle = handleOf(me)
  const uid = String(me.user_id || payload?.sub || "")
  const auth = { access: token, uid }

  if (adKeeper) adKeeper.kick(auth)

  return {
    type: "success",
    access: token,
    refresh: "",
    expires: expiresAt(token, payload),
    ...(handle ? { accountId: handle } : {}),
    ...(uid ? { uid } : {}),
    metadata: {
      site: ORIGIN,
      mode: "cli_jwt",
      ...(handle ? { handle } : {}),
      ...(uid ? { userId: uid } : {}),
      ...(me.tier ? { tier: me.tier } : {}),
    },
  }
}
