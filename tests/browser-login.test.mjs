import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  collectTokenCandidates,
  decodeStorageValue,
  findBrowserToken,
  parseInternalStorageKey,
  parseLeveldbLogPairs,
  readBrowserSessionSignals,
  readBrowserTokenCandidates,
  readCliTokenCandidates,
  resolveBrowserLogin,
} from "../src/browser-login.mjs"
import { encodedKey, logRecord, profileWithStorage } from "./browser-fixture.mjs"

const API_TOKEN = [
  "eyJhbGciOiJIUzI1NiJ9",
  Buffer.from(JSON.stringify({ sub: "uuid-browser", exp: 9_999_999_999 })).toString("base64url"),
  "signature-part-long-enough",
].join(".")

const CLERK_TOKEN = "v1.v1-encrypted-payload-that-is-not-json-at-all-but-long.ciphertext-and-tag-long-enough-to-pass-shape-check"

const fixtureRoot = (entries) => profileWithStorage(entries)

test("LevelDB .log WriteBatch 解析出 user key 与 sequence", () => {
  const key = Buffer.from("_https://freepi.ai\0auth_token", "latin1")
  const batch = logRecord([[1, key, Buffer.from(API_TOKEN)]])
  const pairs = parseLeveldbLogPairs(batch)
  assert.equal(pairs.length, 1)
  assert.deepEqual(pairs[0][1].toString(), API_TOKEN)
  const info = parseInternalStorageKey(pairs[0][0])
  assert.equal(info.origin, "https://freepi.ai")
  assert.equal(info.key, "auth_token")
  assert.equal(info.sequence, 1n)
  assert.equal(info.type, 1)
  assert.equal(decodeStorageValue(pairs[0][1]), API_TOKEN)
})

test("候选凭据按 API token 优先、sequence 最新优先，删除记录生效", () => {
  const oldKey = encodedKey("https://freepi.ai", "auth_token", 3)
  const newKey = encodedKey("https://freepi.ai", "auth_token", 9)
  const clerkKey = encodedKey("https://freepi.ai", "__clerk_protect_st:clerk.freepi.ai", 20)
  const deletedKey = encodedKey("https://freepi.ai", "access_token", 30)
  const otherOrigin = encodedKey("https://evil.example", "auth_token", 40)
  const clerkValue = Buffer.from(JSON.stringify({ token: CLERK_TOKEN }))
  const pairs = [
    [oldKey, Buffer.from("old-token-but-still-a-jwt-payload-here-1234567890")],
    [newKey, Buffer.from(API_TOKEN)],
    [clerkKey, clerkValue],
    [deletedKey, Buffer.alloc(0)],
    [otherOrigin, Buffer.from(API_TOKEN)],
  ]
  const candidates = collectTokenCandidates(pairs)
  assert.equal(candidates.length, 2)
  assert.equal(candidates[0].token, API_TOKEN)
  assert.equal(candidates[0].apiLike, true)
  assert.equal(candidates[1].token, CLERK_TOKEN)
  assert.equal(candidates[1].clerkProtect, true)
})

test("readBrowserTokenCandidates 从模拟 Chrome profile 读出 token", () => {
  const key = Buffer.from("_https://accounts.freepi.ai\0__clerk_protect_st:clerk.freepi.ai", "latin1")
  const value = Buffer.from(JSON.stringify({ token: CLERK_TOKEN }))
  const fixture = fixtureRoot(logRecord([[1, key, value]]))
  try {
    const list = readBrowserTokenCandidates({ roots: [{ id: "chrome", root: fixture.root }], now: () => Date.now() })
    assert.equal(list.length, 1)
    assert.equal(list[0].token, CLERK_TOKEN)
    assert.equal(list[0].origin, "https://accounts.freepi.ai")
  } finally {
    rmSync(fixture.base, { recursive: true, force: true })
  }
})

test("findBrowserToken 用 /me 验活，只接受 API token", async () => {
  const key = Buffer.from("_https://freepi.ai\0auth_token", "latin1")
  const fixture = fixtureRoot(logRecord([[1, key, Buffer.from(API_TOKEN)]]))
  const calls = []
  const client = {
    me: async (token) => {
      calls.push(token)
      return token === API_TOKEN ? { status: 200, data: { user_id: "uuid-browser" } } : { status: 401, data: { code: "unauthorized" } }
    },
  }
  try {
    const found = await findBrowserToken({ client, roots: [{ id: "chrome", root: fixture.root }] })
    assert.equal(found.token, API_TOKEN)
    assert.deepEqual(calls, [API_TOKEN])
  } finally {
    rmSync(fixture.base, { recursive: true, force: true })
  }
})

test("只有 Clerk 会话时给出明确的设备码登录提示", async () => {
  const key = Buffer.from("_https://freepi.ai\0__clerk_protect_st:clerk.freepi.ai", "latin1")
  const value = Buffer.from(JSON.stringify({ token: CLERK_TOKEN }))
  const fixture = fixtureRoot(logRecord([[1, key, value]]))
  const client = { me: async () => ({ status: 401, data: { code: "unauthorized" } }) }
  try {
    await assert.rejects(
      () => findBrowserToken({ client, roots: [{ id: "chrome", root: fixture.root }] }),
      /Clerk 网页会话.*GitHub 设备码登录/u,
    )
  } finally {
    rmSync(fixture.base, { recursive: true, force: true })
  }
})

test("readBrowserSessionSignals 识别 Clerk 已登录会话，resolveBrowserLogin 返回 connect 而非设备码", async () => {
  const key = Buffer.from("_https://freepi.ai\0__clerk_protect_st:clerk.freepi.ai", "latin1")
  const value = Buffer.from(JSON.stringify({ token: CLERK_TOKEN }))
  const fixture = fixtureRoot(logRecord([[1, key, value]]))
  const roots = [{ id: "chrome", name: "Chrome", root: fixture.root }]
  const client = { me: async () => ({ status: 401, data: { code: "unauthorized" } }) }
  try {
    const signals = readBrowserSessionSignals({ roots })
    assert.equal(signals.signedIn, true)
    assert.deepEqual(signals.origins, ["https://freepi.ai"])
    const found = await resolveBrowserLogin({ client, roots })
    assert.equal(found.kind, "connect")
    assert.equal(found.cookie, "")
    assert.equal(found.via, "Chrome")
  } finally {
    rmSync(fixture.base, { recursive: true, force: true })
  }
})

test("readCliTokenCandidates 读取 free-pi-cli 的 credentials.json", () => {
  const base = mkdtempSync(join(tmpdir(), "freepi-cli-creds-"))
  const path = join(base, "credentials.json")
  writeFileSync(path, JSON.stringify({ token: API_TOKEN, issuer: "https://api.freepi.ai" }))
  try {
    const list = readCliTokenCandidates({ env: { FREEPI_CREDENTIALS_PATH: path }, home: base })
    assert.equal(list.length, 1)
    assert.equal(list[0].token, API_TOKEN)
    assert.equal(list[0].source.label, "free-pi-cli credentials.json")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("新键名与 JSON 字段中的 API JWT 也能直接从浏览器读出", () => {
  const pairs = [
    [encodedKey("https://freepi.ai", "freepi.api_key", 7), Buffer.from(JSON.stringify({ apiKey: API_TOKEN }))],
    [encodedKey("https://freepi.ai", "session_token", 8), Buffer.from(JSON.stringify({ jwt: API_TOKEN }))],
  ]
  const candidates = collectTokenCandidates(pairs)
  assert.equal(candidates.length, 2)
  assert.equal(candidates.every((c) => c.token === API_TOKEN && c.apiLike), true)
})
