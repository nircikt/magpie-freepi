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

// 跨冷启动缓存：广告/额度/目录状态与版本协商、并发闸门一样放在 globalThis，
// 宿主每请求重建插件实例时不会丢（launch banner 去重、5 轮 inline 节奏、负缓存都依赖它）。
export function sharedMap(name) {
  const s = shared()
  if (!s.maps) s.maps = {}
  if (!s.maps[name]) s.maps[name] = new Map()
  return s.maps[name]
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

// R19-B5：签到日期必须按账号隔离。旧文件只有一个全局 signedDate，同 provider 的
// 第二个账号当天永远被判「已签到」。新格式 { accounts: { <uid>: date }, signedDate, at }：
// - 有 accounts[uid] 就用它；
// - 没有该账号记录时，回退旧版全局 signedDate（保守：宁可不重复签，也不重复打上游）。
function checkinFile(dir) {
  return path.join(dir || defaultStateDir(), "freepi-checkin.json")
}

function readCheckinState(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(checkinFile(dir), "utf8"))
    const hasAccounts = Boolean(data && typeof data.accounts === "object" && data.accounts)
    const accounts = hasAccounts ? data.accounts : {}
    return { accounts, legacy: String(data?.signedDate || ""), hasAccounts }
  } catch {
    return { accounts: {}, legacy: "", hasAccounts: false }
  }
}

export function loadSignedDate(dir, uid = "") {
  const { accounts, legacy, hasAccounts } = readCheckinState(dir)
  const mine = uid ? String(accounts[uid] || "") : ""
  if (mine) return mine
  // 旧版单账号文件（没有 accounts 字段）或 uid 未知时才回退顶层 signedDate；
  // 新版多账号文件里 A 的签到不能把 B 误判成已签到。
  return !uid || !hasAccounts ? legacy : ""
}

export function saveSignedDate(dir, uid, date) {
  const file = checkinFile(dir)
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  try {
    const { accounts } = readCheckinState(dir)
    const next = { ...accounts }
    if (uid) next[uid] = date
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // 兼容旧格式：signedDate 保留为「最近一次签到日」，供老版本/人工排查阅读。
    // 临时文件 + rename 原子替换，避免写到一半崩溃留下半个 JSON 把签到去重弄丢。
    fs.writeFileSync(temp, JSON.stringify({ signedDate: date, at: new Date().toISOString(), accounts: next }), { mode: 0o600 })
    fs.renameSync(temp, file)
  } catch {
    // 落盘失败不阻断签到（内存态仍去重）
    try { fs.rmSync(temp, { force: true }) } catch { /* 清理临时文件失败忽略 */ }
  }
}
