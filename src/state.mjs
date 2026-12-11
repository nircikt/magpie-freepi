// 跨实例共享状态（globalThis 闸门）+ 签到落盘 + 客户端版本协商。
//
// 宿主每请求冷启动插件宿主（陷阱 #23/#34），闭包内存态跨请求丢失：
// - 版本协商：catalog 拉到 /client-version 的 min/latest 后记到 globalThis，
//   relay/checkin 发头时取 max(本地基线, min)，上游抬 min 不再全量 426。
// - 并发闸门：relay 与 checkin 共用 inflight 计数，单并发账号下签到不与用户对话抢道。
// - 签到去重：signedDate 落盘（magpie 配置目录 freepi-checkin.json），跨冷启动同日只签一次。
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

const KEY = "__freepiSharedV1"

export function shared() {
  if (!globalThis[KEY]) globalThis[KEY] = { clientMin: "", clientLatest: "", inflight: 0 }
  return globalThis[KEY]
}

export function resetShared() {
  globalThis[KEY] = { clientMin: "", clientLatest: "", inflight: 0 }
}

export function compareVersion(a, b) {
  const pa = String(a ?? "").split(".").map((n) => parseInt(n, 10) || 0)
  const pb = String(b ?? "").split(".").map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d > 0 ? 1 : -1
  }
  return 0
}

export function noteClientVersion(info = {}) {
  const s = shared()
  if (info.min) s.clientMin = String(info.min)
  if (info.latest) s.clientLatest = String(info.latest)
}

// 只向上协商到上游 min（不冒充比自身行为更新的 latest），保证永不低于 min。
export function effectiveClientVersion(base) {
  const min = shared().clientMin
  return min && compareVersion(min, base) > 0 ? min : base
}

export function enterRequest() {
  shared().inflight += 1
}

export function exitRequest() {
  shared().inflight = Math.max(0, shared().inflight - 1)
}

export function requestInFlight() {
  return shared().inflight > 0
}

export function defaultStateDir() {
  return path.join(os.homedir(), ".config", "magpie")
}

export function loadSignedDate(dir) {
  try {
    const file = path.join(dir || defaultStateDir(), "freepi-checkin.json")
    const data = JSON.parse(fs.readFileSync(file, "utf8"))
    return String(data?.signedDate || "")
  } catch {
    return ""
  }
}

export function saveSignedDate(dir, date) {
  try {
    const file = path.join(dir || defaultStateDir(), "freepi-checkin.json")
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ signedDate: date, at: new Date().toISOString() }))
  } catch {
    // 落盘失败不阻断签到（内存态仍去重）
  }
}