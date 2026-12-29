import { modelEntry } from "./provider.mjs"
import { tokenOf } from "./auth.mjs"
import { messageOfBody } from "./errors.mjs"
import { noteClientVersion, sharedMap } from "./state.mjs"

const CATALOG_TTL_MS = 10 * 60_000
const CATALOG_FAILURE_TTL_MS = 30_000
const KNOWN_MODALITIES = ["text", "image", "audio", "video", "pdf"]

function cleanName(value) {
  return String(value ?? "")
    .replace(/\s*·\s*[🔥]?\s*Free Unlimited: limited time\s*$/iu, "")
    .replace(/\s*·\s*daily limit(?:\s*·\s*~\d+(?:\.\d+)?x usage)?\s*$/iu, "")
    .replace(/\s*·\s*~\d+(?:\.\d+)?x usage\s*$/iu, "")
    .replace(/\s*·\s*unavailable\s*$/iu, "")
    .replace(/\s*🔥+$/u, "")
    .trim()
}

const PROTO_NAMES = new Set(["__proto__", "prototype", "constructor"])

export function catalogName(model) {
  const base = cleanName(model?.display_name || model?.name || model?.id)
  const parts = [base]
  if (model?.section === "defense") parts.push("Defense")
  if (model?.note) parts.push(String(model.note))
  return parts.filter(Boolean).join(" · ")
}

// 目录若带输入模态字段（input_modalities / modalities.input / capabilities.input），
// 按目录动态补齐能力；缺失时保持 provider.mjs 的已验证 MODEL_INPUTS 兜底，不猜未证实能力。
export function inputsFromCatalog(model) {
  const raw = model?.input_modalities ?? model?.modalities?.input ?? model?.capabilities?.input
  if (Array.isArray(raw)) {
    const list = [...new Set(raw.map((v) => String(v ?? "").toLowerCase()).filter((v) => KNOWN_MODALITIES.includes(v)))]
    return list.length ? list : undefined
  }
  if (raw && typeof raw === "object") {
    const list = KNOWN_MODALITIES.filter((v) => raw[v] === true)
    return list.length ? list : undefined
  }
  return undefined
}

export function entryFromCatalog(model, { defaultId } = {}) {
  const id = String(model?.id ?? "").trim()
  if (!id || model?.unavailable === true) return null

  const free = model?.free === true
  const usage = model?.usage_x === null || model?.usage_x === undefined
    ? ""
    : String(model.usage_x).trim()
  const inputs = inputsFromCatalog(model)

  return modelEntry({
    id,
    name: catalogName(model),
    free,
    rate: free || !usage ? undefined : `x${usage}`,
    default: id === defaultId,
    ...(inputs ? { inputs } : {}),
  })
}

export function modelsFromCatalog(catalog, { defaultId } = {}) {
  const out = {}
  const list = Array.isArray(catalog?.models) ? catalog.models : []
  const firstMain = list.find((m) => m?.section !== "defense" && m?.unavailable !== true)
  const chosenDefault = defaultId ?? (firstMain?.id ? String(firstMain.id) : "")
  for (const model of list) {
    const entry = entryFromCatalog(model, { defaultId: chosenDefault })
    if (entry && !PROTO_NAMES.has(entry.id)) out[entry.id] = entry
  }
  return out
}

export function createCatalogReader({ client, ttlMs = CATALOG_TTL_MS, failureTtlMs = CATALOG_FAILURE_TTL_MS, now = () => Date.now() } = {}) {
  if (!client) throw new Error("createCatalogReader 需要 client")

  const cache = sharedMap("catalogCache")
  const inflight = sharedMap("catalogInflight")
  const failures = sharedMap("catalogFailures")
  const MAX_ENTRIES = 64

  function prune() {
    while (cache.size > MAX_ENTRIES) {
      const oldest = [...cache.entries()].sort((left, right) => left[1].at - right[1].at)[0]
      if (!oldest) break
      cache.delete(oldest[0])
    }
    while (failures.size > MAX_ENTRIES) {
      const oldest = [...failures.entries()].sort((left, right) => left[1].at - right[1].at)[0]
      if (!oldest) break
      failures.delete(oldest[0])
    }
  }

  async function fetchCatalog(token) {
    const running = inflight.get(token)
    if (running) return running
    const task = (async () => {
      const res = await client.clientVersion(token)
      if (res.status !== 200 || !res.data) {
        const message = messageOfBody(res.data)
        throw new Error(`/client-version HTTP ${res.status}${message ? ` · ${message.slice(0, 120)}` : ""}`)
      }
      noteClientVersion(res.data)
      return res.data
    })().finally(() => inflight.delete(token))
    inflight.set(token, task)
    return task
  }

  async function refresh(token, key, defaultId) {
    try {
      const catalog = await fetchCatalog(token)
      const models = modelsFromCatalog(catalog, { defaultId })
      if (Object.keys(models).length === 0) {
        // R19-B8：空目录也要写失败 TTL；旧写法不写 failures，负缓存形同不存在（实测 3 读 3 次上游）。
        failures.set(key, { at: now(), message: "empty catalog" })
        prune()
        return cache.get(key)?.models ?? null
      }
      cache.set(key, { at: now(), models })
      failures.delete(key)
      prune()
      return models
    } catch (error) {
      failures.set(key, {
        at: now(),
        message: String(error?.message ?? error ?? "").slice(0, 120),
      })
      prune()
      return cache.get(key)?.models ?? null
    }
  }

  async function read(auth, { defaultId } = {}) {
    prune()
    const token = tokenOf(auth)
    if (!token) return null

    const key = `${token}\0${defaultId ?? ""}`
    const hit = cache.get(key)
    if (hit && now() - hit.at < ttlMs) return hit.models

    const failedAt = failures.get(key)
    if (failedAt && now() - failedAt.at < failureTtlMs) return hit?.models ?? null

    if (hit) {
      refresh(token, key, defaultId).catch(() => {})
      return hit.models
    }
    return refresh(token, key, defaultId)
  }

  return { read }
}
