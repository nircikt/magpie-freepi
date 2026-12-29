// 官方 dsh-free-pi-official 的「安装密钥 + 广告条在线心跳」协议复刻。
// 用户已在 FreePi 网页同意条款并登录 GitHub（凭据文件里的 JWT），这里用同一账号把本机
// 安装密钥注册到网关并维持 /dsh/frame/beat，使 /v1/chat/completions 接受官方 DSH 客户端身份。
import { createHash, randomBytes } from "node:crypto"
import { chmodSync, linkSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { tokenOf } from "./auth.mjs"

const KEY_RE = /^fpi_[A-Za-z0-9_-]{32,96}$/
const BASE = "https://api.freepi.ai"
export const DSH_CLIENT = "dsh"
export const DSH_VERSION = "0.1.0-beta.3"

/** 与官方插件同一个密钥文件，避免两个插件各自生成一份安装身份。 */
export function loadInstallSecret(home = process.env.DSH_HOME ?? join(homedir(), ".dsh")) {
  const file = join(home, "freepi-install.json")
  try {
    const secret = JSON.parse(readFileSync(file, "utf8")).secret
    if (typeof secret === "string" && KEY_RE.test(secret)) {
      chmodSync(file, 0o600)
      return secret
    }
  } catch {
  }
  const secret = `fpi_${randomBytes(32).toString("base64url")}`
  mkdirSync(home, { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`
  writeFileSync(temp, JSON.stringify({ secret }), { mode: 0o600, flag: "wx" })
  try {
    for (;;) {
      try {
        linkSync(temp, file)
        return secret
      } catch (error) {
        if (error.code !== "EEXIST") throw error
        let winner
        try {
          winner = JSON.parse(readFileSync(file, "utf8")).secret
        } catch {
        }
        if (typeof winner === "string" && KEY_RE.test(winner)) {
          chmodSync(file, 0o600)
          return winner
        }
        try {
          unlinkSync(temp)
        } catch {
        }
      }
    }
  } finally {
    rmSync(temp, { force: true })
  }
}

export function installIdOf(secret) {
  return createHash("sha256").update(secret).digest("hex").slice(0, 32)
}

export function createDshBar({ getAuth, fetchImpl = globalThis.fetch, now = () => Date.now(), logger, defaultBeatMs = 3000 } = {}) {
  let secret = ""
  let installId = ""
  let readyAt = 0
  let beatMs = defaultBeatMs
  let timer = 0
  let stopped = false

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

  async function claim(token) {
    return post("/dsh/frame/claim", token, { install_id: installId })
  }

  async function beat(token) {
    return post("/dsh/frame/beat", token, {
      install_id: installId,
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

  function scheduleBeat() {
    if (timer || stopped) return
    const tick = async () => {
      timer = 0
      if (stopped) return
      try {
        const auth = await getAuth()
        const token = tokenOf(auth)
        if (!token) return
        const res = await beat(token)
        if (res.json?.beat_interval_ms) beatMs = res.json.beat_interval_ms
        if (res.status === 401 || res.json?.code === "unknown_install") {
          await ensure({ force: true })
        }
      } catch {
      } finally {
        if (!stopped) scheduleBeat()
      }
    }
    timer = setTimeout(tick, Math.max(1000, beatMs))
    timer.unref?.()
  }

  /** 注册本机安装密钥并启动心跳；失败时抛错，由调用方回退到原有 JWT 路径。 */
  async function ensure({ force = false } = {}) {
    if (!secret) {
      secret = loadInstallSecret()
      installId = installIdOf(secret)
    }
    if (!force && readyAt && now() - readyAt < 60_000 && timer) return secret
    const auth = await getAuth()
    const token = tokenOf(auth)
    if (!token) throw new Error("还没有登录 free-pi")
    const c = await claim(token)
    if (c.status !== 200) {
      throw Object.assign(new Error(`dsh claim HTTP ${c.status}`), { status: c.status })
    }
    const b = await beat(token)
    if (b.status !== 200 || b.json?.good !== true) {
      throw Object.assign(new Error(`dsh beat HTTP ${b.status}: ${b.text.slice(0, 160)}`), { status: b.status })
    }
    if (b.json?.beat_interval_ms) beatMs = b.json.beat_interval_ms
    readyAt = now()
    scheduleBeat()
    if (c.json?.handle && logger) {
      try {
        logger(`free-pi 官方 DSH 会话已就绪（${c.json.handle}）`)
      } catch {
      }
    }
    return secret
  }

  function chatHeaders(sessionId) {
    return {
      "x-freepi-client": DSH_CLIENT,
      "x-freepi-client-version": DSH_VERSION,
      "x-session-id": sessionId,
    }
  }

  function stop() {
    stopped = true
    if (timer) {
      clearTimeout(timer)
      timer = 0
    }
  }

  return { ensure, chatHeaders, stop, status: () => ({ installId, readyAt, beatMs, running: Boolean(timer) }) }
}
