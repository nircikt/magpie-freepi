// 读取本机 Chromium 系浏览器 Local Storage 中的 FreePi 登录态。
// 只读 LevelDB（.log / .ldb），不碰 Cookie（独占锁 + App-Bound 加密），不写回浏览器。
import { readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { ApiError, CODES } from "./errors.mjs"
import { normalizeToken } from "./auth.mjs"

const TABLE_MAGIC = Buffer.from("57fb808b247547db", "hex")
const MAX_SESSION_KEYS = 200_000

export const BROWSER_PROFILE_ROOTS = [
  { id: "chrome", name: "Chrome", parts: ["Google", "Chrome", "User Data"] },
  { id: "edge", name: "Edge", parts: ["Microsoft", "Edge", "User Data"] },
  { id: "brave", name: "Brave", parts: ["BraveSoftware", "Brave-Browser", "User Data"] },
  { id: "chromium", name: "Chromium", parts: ["Chromium", "User Data"] },
]

// FreePi 网页/登录域，以及未来可能承载 API token 的本地键名。
const SESSION_KEYS = new Set([
  "__clerk_protect_st:clerk.freepi.ai",
  "auth_token",
  "access_token",
  "token",
  "freepi_token",
  "freepi:token",
  "session_token",
])

const CRC32C_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i += 1) {
    let c = i
    for (let bit = 0; bit < 8; bit += 1) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : (c >>> 1) >>> 0
    table[i] = c >>> 0
  }
  return table
})()

function varint(buffer, offset = 0) {
  let value = 0
  let shift = 0
  while (offset < buffer.length && shift <= 56) {
    const byte = buffer[offset]
    offset += 1
    value += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return { value, offset }
    shift += 7
  }
  return { value: -1, offset }
}

function snappyDecompress(source) {
  const length = varint(source, 0)
  if (length.value < 0 || length.value > 64 * 1024 * 1024) throw new Error("LevelDB Snappy 长度异常")
  const out = Buffer.allocUnsafe(length.value)
  let input = length.offset
  let output = 0
  while (input < source.length) {
    const tag = source[input]
    input += 1
    const kind = tag & 3
    if (kind === 0) {
      let run = tag >>> 2
      if (run < 60) {
        run += 1
      } else {
        const extra = run - 59
        if (extra < 1 || extra > 4 || input + extra > source.length) throw new Error("LevelDB Snappy literal 截断")
        let encoded = 0
        for (let i = 0; i < extra; i += 1) encoded += source[input + i] * 2 ** (8 * i)
        input += extra
        run = encoded + 1
      }
      if (input + run > source.length || output + run > out.length) throw new Error("LevelDB Snappy literal 越界")
      source.copy(out, output, input, input + run)
      input += run
      output += run
      continue
    }
    let run = 0
    let distance = 0
    if (kind === 1) {
      run = 4 + ((tag >>> 2) & 7)
      if (input >= source.length) throw new Error("LevelDB Snappy copy 截断")
      distance = ((tag & 0xe0) << 3) | source[input]
      input += 1
    } else if (kind === 2) {
      run = 1 + (tag >>> 2)
      if (input + 2 > source.length) throw new Error("LevelDB Snappy copy 截断")
      distance = source.readUInt16LE(input)
      input += 2
    } else {
      run = 1 + (tag >>> 2)
      if (input + 4 > source.length) throw new Error("LevelDB Snappy copy 截断")
      distance = source.readUInt32LE(input)
      input += 4
    }
    if (!distance || distance > output || output + run > out.length) throw new Error("LevelDB Snappy copy 越界")
    for (let i = 0; i < run; i += 1) {
      out[output] = out[output - distance]
      output += 1
    }
  }
  if (output !== out.length) throw new Error("LevelDB Snappy 解压长度不符")
  return out
}

function blockHandle(buffer, offset) {
  const start = varint(buffer, offset)
  if (start.value < 0) throw new Error("LevelDB BlockHandle 偏移损坏")
  const size = varint(buffer, start.offset)
  if (size.value < 0) throw new Error("LevelDB BlockHandle 长度损坏")
  return { offset: start.value, size: size.value, next: size.offset }
}

function readBlock(file, handle) {
  if (handle.offset < 0 || handle.size < 0 || handle.offset + handle.size + 1 > file.length) {
    throw new Error("LevelDB block 越界")
  }
  const type = file[handle.offset + handle.size]
  const raw = file.subarray(handle.offset, handle.offset + handle.size)
  if (type === 0) return raw
  if (type === 1) return snappyDecompress(raw)
  throw new Error(`LevelDB block 压缩类型未知: ${type}`)
}

function blockEntries(block) {
  if (!block || block.length < 4) return []
  const restarts = block.readUInt32LE(block.length - 4)
  if (restarts > 1_000_000) throw new Error("LevelDB restart 数量异常")
  const restartOffset = block.length - 4 - restarts * 4
  if (restartOffset < 0) throw new Error("LevelDB restart 区越界")
  const pairs = []
  let offset = 0
  let previous = Buffer.alloc(0)
  while (offset < restartOffset) {
    const shared = varint(block, offset)
    if (shared.value < 0) throw new Error("LevelDB key shared 损坏")
    const nonShared = varint(block, shared.offset)
    if (nonShared.value < 0) throw new Error("LevelDB key 长度损坏")
    const valueLen = varint(block, nonShared.offset)
    if (valueLen.value < 0) throw new Error("LevelDB value 长度损坏")
    if (shared.value > previous.length) throw new Error("LevelDB key 前缀越界")
    offset = valueLen.offset
    if (offset + nonShared.value + valueLen.value > restartOffset) throw new Error("LevelDB entry 越界")
    const key = Buffer.concat([previous.subarray(0, shared.value), block.subarray(offset, offset + nonShared.value)])
    offset += nonShared.value
    const value = block.subarray(offset, offset + valueLen.value)
    offset += valueLen.value
    previous = key
    pairs.push([key, value])
    if (pairs.length > MAX_SESSION_KEYS) throw new Error("LevelDB entry 数量异常")
  }
  return pairs
}

export function parseLeveldbTablePairs(file) {
  if (!file || file.length < 48 || !file.subarray(file.length - 8).equals(TABLE_MAGIC)) return []
  const footer = file.length - 48
  const meta = blockHandle(file, footer)
  const index = blockHandle(file, meta.next)
  const pairs = []
  for (const [, encodedHandle] of blockEntries(readBlock(file, index))) {
    pairs.push(...blockEntries(readBlock(file, blockHandle(encodedHandle, 0))))
  }
  return pairs
}

export function parseLeveldbLogPairs(buffer) {
  const pairs = []
  let fragmented = null
  for (let blockStart = 0; blockStart < buffer.length; blockStart += 32 * 1024) {
    const blockEnd = Math.min(buffer.length, blockStart + 32 * 1024)
    let offset = blockStart
    while (offset + 7 <= blockEnd) {
      let length = buffer.readUInt16LE(offset + 4)
      let kind = buffer[offset + 6]
      offset += 7
      if (kind === 0 && length === 0) break
      if (offset + length > blockEnd) break
      const payload = buffer.subarray(offset, offset + length)
      offset += length
      if (kind === 2) {
        const assembled = fragmented ? Buffer.concat([fragmented, payload]) : payload
        pairs.push(...parseWriteBatch(assembled))
        fragmented = null
      } else if (kind === 3) {
        fragmented = fragmented ? Buffer.concat([fragmented, payload]) : payload
      } else if (kind === 1) {
        fragmented = payload
      }
    }
  }
  return pairs
}

function parseWriteBatch(payload) {
  if (!Buffer.isBuffer(payload) || payload.length < 12) return []
  const count = payload.readUInt32LE(8)
  if (count > MAX_SESSION_KEYS) return []
  const batchSequence = payload.readBigUInt64LE(0)
  const pairs = []
  let offset = 12
  for (let i = 0; i < count; i += 1) {
    if (offset >= payload.length) break
    const tag = payload[offset]
    offset += 1
    if (tag !== 0 && tag !== 1) break
    const keyLen = varint(payload, offset)
    if (keyLen.value < 0 || keyLen.offset + keyLen.value > payload.length) break
    offset = keyLen.offset
    const userKey = payload.subarray(offset, offset + keyLen.value)
    offset += keyLen.value
    let value = Buffer.alloc(0)
    if (tag === 1) {
      const valueLen = varint(payload, offset)
      if (valueLen.value < 0 || valueLen.offset + valueLen.value > payload.length) break
      offset = valueLen.offset
      value = payload.subarray(offset, offset + valueLen.value)
      offset += valueLen.value
    }
    // .log 的 WriteBatch 存 user key，补上 sequence/type 尾缀以与 .ldb 统一比较
    const internalKey = Buffer.allocUnsafe(userKey.length + 8)
    userKey.copy(internalKey)
    internalKey[userKey.length] = tag
    let sequence = batchSequence + BigInt(i)
    for (let byte = 1; byte < 8; byte += 1) {
      internalKey[userKey.length + byte] = Number(sequence & 0xffn)
      sequence >>= 8n
    }
    pairs.push([internalKey, value])
  }
  return pairs
}

function plausibleText(text) {
  if (!text || text.length < 8) return false
  let ascii = 0
  let count = 0
  for (const char of text) {
    const code = char.codePointAt(0)
    if (code === 0 || (code < 0x20 && code !== 9 && code !== 10 && code !== 13)) return false
    if (code >= 0x20 && code <= 0x7e) ascii += 1
    count += 1
  }
  return count > 0 && ascii / count > 0.9
}

export function decodeStorageValue(bytes) {
  if (!bytes || !bytes.length) return ""
  for (let skip = 0; skip <= 4 && skip < bytes.length; skip += 1) {
    if (skip > 0 && bytes[skip - 1] > 1) break
    const text = bytes.subarray(skip).toString("utf8")
    if (plausibleText(text)) return text.trim()
  }
  for (let skip = 0; skip <= 4 && skip < bytes.length; skip += 1) {
    const text = bytes.subarray(skip).toString("utf16le")
    if (plausibleText(text)) return text.trim()
  }
  return ""
}

function isFreepiOrigin(origin) {
  try {
    const url = new URL(origin)
    return url.protocol === "https:" && (url.hostname === "freepi.ai" || url.hostname.endsWith(".freepi.ai"))
  } catch {
    return false
  }
}

export function parseInternalStorageKey(internalKey) {
  if (!Buffer.isBuffer(internalKey) || internalKey.length <= 8) return null
  const trailer = internalKey.subarray(internalKey.length - 8)
  const type = trailer[0]
  let sequence = 0n
  for (let i = 1; i < 8; i += 1) sequence |= BigInt(trailer[i]) << BigInt(8 * (i - 1))
  const userKey = internalKey.subarray(0, internalKey.length - 8)
  const zero = userKey.indexOf(0)
  if (zero < 1) return null
  let origin = userKey.subarray(0, zero).toString("utf8")
  if (origin.startsWith("_")) origin = origin.slice(1)
  if (!isFreepiOrigin(origin)) return null
  const key = userKey.subarray(zero + 1).toString("latin1").replace(/^[\x00-\x1f]+/, "")
  return { origin, key, sequence, type }
}

function isJwtLike(token) {
  const parts = String(token ?? "").split(".")
  return parts.length === 3 && parts[1].length >= 10 && parts[2].length >= 20
}

function tokenFromValue(raw, key) {
  const text = decodeStorageValue(raw)
  if (!text) return ""
  if (key.startsWith("__clerk_protect_st:")) {
    try {
      const parsed = JSON.parse(text)
      return normalizeToken(parsed?.token)
    } catch {
      return ""
    }
  }
  if (text.startsWith("{")) {
    try {
      const parsed = JSON.parse(text)
      return normalizeToken(parsed?.token || parsed?.access_token || parsed?.access)
    } catch {
      return ""
    }
  }
  return normalizeToken(text.replace(/^"|"$/gu, ""))
}

// 把一组 LevelDB pairs 归并为按新鲜度排序的候选凭据；同键取最新 sequence，删除记录(type=0)生效。
export function collectTokenCandidates(pairs, source = {}) {
  const latest = new Map()
  for (const [internalKey, value] of pairs) {
    const info = parseInternalStorageKey(internalKey)
    if (!info || (info.type !== 0 && info.type !== 1) || !SESSION_KEYS.has(info.key)) continue
    const id = `${info.origin}|${info.key}`
    const previous = latest.get(id)
    if (!previous || info.sequence >= previous.sequence) {
      latest.set(id, { ...info, value, source })
    }
  }
  const out = []
  for (const record of latest.values()) {
    if (record.type === 0) continue
    const token = tokenFromValue(record.value, record.key)
    if (!isJwtLike(token)) continue
    const clerkProtect = token.startsWith("v1.")
    let apiLike = false
    if (!clerkProtect) {
      try {
        const payload = JSON.parse(Buffer.from(token.split(".")[1].replace(/-/gu, "+").replace(/_/gu, "/"), "base64").toString("utf8"))
        apiLike = Boolean(payload?.sub || payload?.user_id || payload?.exp)
      } catch {
        apiLike = false
      }
    }
    out.push({
      token,
      key: record.key,
      origin: record.origin,
      sequence: record.sequence,
      apiLike,
      clerkProtect,
      source: record.source,
    })
  }
  out.sort((a, b) => Number(b.apiLike) - Number(a.apiLike) || (b.sequence > a.sequence ? 1 : b.sequence < a.sequence ? -1 : 0))
  return out
}

function profileDirs(root) {
  try {
    if (!statSync(root).isDirectory()) return []
    return readdirSync(root)
      .filter((name) => name === "Default" || name.startsWith("Profile "))
      .map((name) => join(root, name, "Local Storage", "leveldb"))
      .filter((dir) => {
        try {
          return statSync(dir).isDirectory()
        } catch {
          return false
        }
      })
  } catch {
    return []
  }
}

function defaultRoots(env, home) {
  const roots = []
  const localAppData = env.LOCALAPPDATA
    || (process.platform === "win32" ? join(home, "AppData", "Local") : "")
  if (localAppData) {
    for (const b of BROWSER_PROFILE_ROOTS) {
      roots.push({ ...b, root: join(localAppData, ...b.parts) })
    }
  }
  // macOS / Linux：Chromium 系浏览器数据目录在 ~/Library/Application Support 或 ~/.config 下。
  for (const support of [join(home, "Library", "Application Support"), join(home, ".config")]) {
    roots.push(
      { id: "chrome", root: join(support, "google-chrome") },
      { id: "chrome", root: join(support, "Google", "Chrome") },
      { id: "brave", root: join(support, "BraveSoftware", "Brave-Browser") },
      { id: "brave", root: join(support, "brave") },
      { id: "edge", root: join(support, "microsoft-edge") },
      { id: "edge", root: join(support, "Microsoft", "Edge") },
      { id: "chromium", root: join(support, "chromium") },
    )
  }
  return roots
}

export function readBrowserTokenCandidates({ roots, env = process.env, home = homedir(), now = () => Date.now() } = {}) {
  const list = roots ?? defaultRoots(env, home)
  const cutoff = now() - 30 * 24 * 60 * 60 * 1000
  const pairs = []
  for (const item of list) {
    for (const dir of profileDirs(item.root)) {
      let files
      try {
        files = readdirSync(dir).filter((f) => /\.log$|\.ldb$/.test(f))
      } catch {
        continue
      }
      for (const file of files) {
        let bytes
        try {
          const path = join(dir, file)
          const stat = statSync(path)
          if (stat.mtimeMs < cutoff || stat.size > 256 * 1024 * 1024) continue
          bytes = readFileSync(path)
        } catch {
          continue
        }
        try {
          pairs.push(...(file.endsWith(".ldb") ? parseLeveldbTablePairs(bytes) : parseLeveldbLogPairs(bytes)))
        } catch {
          // 单个损坏的 LevelDB 文件不应阻断其余浏览器/配置文件的读取
        }
      }
    }
  }
  return collectTokenCandidates(pairs)
}

export async function findBrowserToken({ client, roots, env, home, signal } = {}) {
  const candidates = readBrowserTokenCandidates({ roots, env, home })
  let sawClerk = false
  for (const candidate of candidates.slice(0, 8)) {
    if (signal?.aborted) {
      throw new ApiError("读取浏览器登录态已取消", { status: 499, code: CODES.signInRequired })
    }
    if (candidate.clerkProtect) sawClerk = true
    let res
    try {
      res = await client.me(candidate.token, { signal })
    } catch {
      continue
    }
    if (res.status === 200 && res.data) {
      return { token: candidate.token, source: candidate }
    }
  }
  if (sawClerk) {
    throw new ApiError(
      "浏览器里只找到了 Clerk 网页会话（__clerk_protect_st:clerk.freepi.ai），FreePi API 不接受该凭据；请使用「GitHub 设备码登录」",
      { status: 401, code: CODES.signInRequired },
    )
  }
  throw new ApiError(
    "未在 Chrome/Edge/Brave/Chromium 的 Local Storage 中找到可用的 FreePi API token；请先在浏览器登录 freepi.ai，或使用「GitHub 设备码登录」",
    { status: 401, code: CODES.signInRequired },
  )
}
