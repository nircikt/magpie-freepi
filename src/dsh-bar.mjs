// 官方 dsh-free-pi-official 的「安装密钥 + 广告条在线心跳」协议复刻。
// 用户已在 FreePi 网页同意条款并登录 GitHub（凭据文件里的 JWT），这里用同一账号把本机
// 安装密钥注册到网关并维持 /dsh/frame/beat，使 /v1/chat/completions 接受官方 DSH 客户端身份。
//
// 跨冷启动共享：宿主每次请求都会重建插件实例，DSH 的 claim/beat 状态与心跳定时器
// 按 token 放进 globalThis 注册表，保证每个账号只有一份 claim + 一条心跳；
// 失败做 30 秒负缓存，避免每个请求都先等 8 秒 claim 超时再回退 JWT。
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { tokenOf } from "./auth.mjs"

const KEY_RE = /^fpi_[A-Za-z0-9_-]{32,96}$/
const BASE = "https://api.freepi.ai"
export const DSH_CLIENT = "dsh"
export const DSH_VERSION = "0.1.0-beta.3"
const READY_TTL_MS = 60_000
const FAILURE_TTL_MS = 30_000
const MAX_ACCOUNTS = 16
const MIN_BEAT_MS = 1_000

const REGISTRY_KEY = "__freepiDshRegistryV1"

function registry() {
  if (!globalThis[REGISTRY_KEY]) globalThis[REGISTRY_KEY] = { installSecret: "", bars: new Map() }
  return globalThis[REGISTRY_KEY]
}

function validSecret(value) {
  return typeof value === "string" && KEY_RE.test(value)
}

/** 与官方插件同一个密钥文件，避免两个插件各自生成一份安装身份。 */
export function loadInstallSecret(home = process.env.DSH_HOME ?? join(homedir(), ".dsh")) {
  const file = join(home, "freepi-install.json")
  try {
    const secret = JSON.parse(readFileSync(file, "utf8")).secret
    if (validSecret(secret)) {
      try { chmodSync(file, 0o600) } catch { /* Windows 上 chmod 可能不支持 */ }
      return secret
    }
  } catch {
    // 文件不存在或内容损坏：走下面重新生成
  }
  const secret = `fpi_${randomBytes(32).toString("base64url")}`
  mkdirSync(home, { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`
  writeFileSync(temp, JSON.stringify({ secret }), { mode: 0o600, flag: "wx" })
  try {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      try {
        linkSync(temp, file)
        return secret
      } catch (error) {
        if (error?.code !== "EEXIST") throw error
      }
      let winner = ""
      try {
        winner = JSON.parse(readFileSync(file, "utf8")).secret
      } catch {
      }
      if (validSecret(winner)) {
        try { chmodSync(file, 0o600) } catch { /* 同上 */ }
        return winner
      }
      // 文件存在但内容损坏（或读到一半）：用临时文件原子覆盖。
      // 旧实现会删掉 temp 再 linkSync，第二次拿到 ENOENT 直接抛错，导致 DSH 身份永久回退。
      try {
        renameSync(temp, file)
        return secret
      } catch {
        // rename 失败（被杀毒/句柄占用等）时重新写 temp 再试一轮
        try { writeFileSync(temp, JSON.stringify({ secret }), { mode: 0o600, flag: "wx" }) } catch { /* 下一轮再试 */ }
      }
    }
    // 兜底：直接覆盖写，保证 DSH 身份不会因为一个坏文件永久失效。
    writeFileSync(file, JSON.stringify({ secret }), { mode: 0o600 })
    return secret
  } finally {
    rmSync(temp, { force: true })
  }
}

export function installIdOf(secret) {
  return createHash("sha256").update(secret).digest("hex").slice(0, 32)
}

/** 清空 DSH 注册表与心跳定时器（测试隔离用）。 */
export function resetDshBars() {
  const reg = registry()
  for (const rec of reg.bars.values()) {
    rec.stopped = true
    if (rec.timer) clearTimeout(rec.timer)
    rec.timer = 0
  }
  globalThis[REGISTRY_KEY] = { installSecret: "", bars: new Map() }
}

export function createDshBar({
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  logger,
  defaultBeatMs = 3000,
  minBeatMs = MIN_BEAT_MS,
  home,
} = {}) {
  let lastRec = null

  function log(message) {
    try {
      logger?.(message)
    } catch {
      // 没有日志通道就算了
    }
  }

  function jwtHeaders(token) {
    return {
      "x-freepi-client": DSH_CLIENT,
      "x-freepi-client-version": DSH_VERSION,
      "x-session-id": crypto.randomUUID(),
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    }
  }

  async function post(path, token, body) {
    const res = await fetchImpl(`${BASE}${path}`, {
      method: "POST",
      headers: jwtHeaders(token),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    })
    const text = await res.text().catch(() => "")
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
    }
    return { status: res.status, json, text }
  }

  function claim(rec) {
    return post("/dsh/frame/claim", rec.token, { install_id: rec.installId })
  }

  function beat(rec) {
    return post("/dsh/frame/beat", rec.token, {
      install_id: rec.installId,
      doc_visible: true,
      v2: true,
      visible: true,
      ratio: 1,
      width: 800,
      height: 96,
      scale: 1,
      input: true,
      webdriver: false,
    })
  }

  function installIdentity() {
    const reg = registry()
    if (!reg.installSecret) reg.installSecret = loadInstallSecret(home ?? undefined)
    return reg.installSecret
  }

  function prune(keepToken) {
    const bars = registry().bars
    while (bars.size > MAX_ACCOUNTS) {
      let victim = ""
      for (const [key, rec] of bars) {
        if (key === keepToken || rec.inflight) continue
        victim = key
        break
      }
      if (!victim) break
      const rec = bars.get(victim)
      rec.stopped = true
      if (rec.timer) clearTimeout(rec.timer)
      rec.timer = 0
      bars.delete(victim)
    }
  }

  function recordFor(token) {
    const bars = registry().bars
    let rec = bars.get(token)
    if (!rec) {
      rec = {
        token,
        secret: installIdentity(),
        installId: "",
        readyAt: 0,
        beatMs: defaultBeatMs,
        timer: 0,
        stopped: false,
        inflight: null,
        failedAt: 0,
        failure: "",
      }
      rec.installId = installIdOf(rec.secret)
      bars.set(token, rec)
      prune(token)
    }
    return rec
  }

  function scheduleBeat(rec) {
    if (rec.timer || rec.stopped) return
    const tick = async () => {
      rec.timer = 0
      if (rec.stopped) return
      try {
        const res = await beat(rec)
        if (Number.isFinite(res.json?.beat_interval_ms)) rec.beatMs = res.json.beat_interval_ms
        if (res.status === 401 || res.json?.code === "unknown_install") {
          rec.readyAt = 0
          await activate(rec, { force: true })
        }
      } catch {
        // 单次心跳失败不致命，下一拍继续
      } finally {
        if (!rec.stopped) scheduleBeat(rec)
      }
    }
    rec.timer = setTimeout(tick, Math.max(minBeatMs, rec.beatMs))
    rec.timer.unref?.()
  }

  async function activate(rec, { force = false } = {}) {
    if (force) rec.readyAt = 0
    const c = await claim(rec)
    if (c.status !== 200) {
      throw Object.assign(new Error(`dsh claim HTTP ${c.status}`), { status: c.status })
    }
    const b = await beat(rec)
    if (b.status !== 200 || b.json?.good !== true) {
      throw Object.assign(new Error(`dsh beat HTTP ${b.status}: ${b.text.slice(0, 160)}`), { status: b.status })
    }
    if (Number.isFinite(b.json?.beat_interval_ms)) rec.beatMs = b.json.beat_interval_ms
    rec.readyAt = now()
    rec.failedAt = 0
    rec.failure = ""
    scheduleBeat(rec)
    if (c.json?.handle) log(`free-pi 官方 DSH 会话已就绪（${c.json.handle}）`)
    return rec.secret
  }

  /** 注册本机安装密钥并启动心跳；失败时抛错，由调用方回退到原有 JWT 路径。 */
  async function ensure({ getAuth, force = false } = {}) {
    const auth = typeof getAuth === "function" ? await getAuth() : getAuth
    const token = tokenOf(auth)
    if (!token) throw new Error("还没有登录 free-pi")
    const rec = recordFor(token)
    lastRec = rec
    if (!force) {
      if (rec.readyAt && now() - rec.readyAt < READY_TTL_MS && rec.timer) return rec.secret
      if (rec.inflight) return rec.inflight
      if (rec.failedAt && now() - rec.failedAt < FAILURE_TTL_MS) {
        throw Object.assign(new Error(`dsh 暂不可用：${rec.failure || "最近一次失败"}`), { status: 0 })
      }
    }
    const task = activate(rec, { force })
      .catch((error) => {
        rec.failedAt = now()
        rec.failure = String(error?.message ?? error).slice(0, 160)
        throw error
      })
      .finally(() => {
        if (rec.inflight === task) rec.inflight = null
      })
    rec.inflight = task
    return task
  }

  function stop() {
    const rec = lastRec
    if (!rec) return
    rec.stopped = true
    if (rec.timer) clearTimeout(rec.timer)
    rec.timer = 0
    registry().bars.delete(rec.token)
    if (lastRec === rec) lastRec = null
  }

  function status() {
    const rec = lastRec
    return {
      installId: rec?.installId ?? "",
      readyAt: rec?.readyAt ?? 0,
      beatMs: rec?.beatMs ?? defaultBeatMs,
      running: Boolean(rec?.timer),
      failedAt: rec?.failedAt ?? 0,
    }
  }

  return { ensure, stop, status }
}