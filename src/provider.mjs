export const PROVIDER = "freepi"
export const PROVIDER_NAME = "FreePi"

export const ORIGIN = "https://api.freepi.ai"
export const BASE = `${ORIGIN}/v1`
export const BROWSER_ORIGIN = "https://freepi.ai"
export const INFERENCE_ORIGIN = "https://inference.freepi.ai"
export const INFERENCE_BASE = `${INFERENCE_ORIGIN}/v1`
export const API_KEY_DASHBOARD = "https://freepi.ai/dashboard/api"

export const SDK = "@ai-sdk/openai-compatible"

export const CLIENT_VERSION = "0.6.45"

export const ME_TTL_MS = 60_000
export const CHAT_TIMEOUT_MS = 600_000
export const REQUEST_TIMEOUT_MS = 30_000

export const ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA1MTIgNTEyIj48cmVjdCB3aWR0aD0iNTEyIiBoZWlnaHQ9IjUxMiIgcng9IjExMiIgZmlsbD0iI2ZmZmZmZiIvPjxwYXRoIGQ9Ik0yMTYgMjQ1TDIwNCAzNzkiIGZpbGw9Im5vbmUiIHN0cm9rZT0iI0Y1QTAzQyIgc3Ryb2tlLXdpZHRoPSIxMDAiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPjxwYXRoIGQ9Ik0zMzIgMjQ1VjMzNVEzMzIgMzgzIDM3MiAzODMiIGZpbGw9Im5vbmUiIHN0cm9rZT0iI0Y1QTAzQyIgc3Ryb2tlLXdpZHRoPSIxMDAiIHN0cm9rZS1saW5lY2FwPSJyb3VuZCIgc3Ryb2tlLWxpbmVqb2luPSJyb3VuZCIvPjxwYXRoIGQ9Ik0xNDYgMTgxSDM5OCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjRjVBMDNDIiBzdHJva2Utd2lkdGg9IjE0OCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PHBhdGggZD0iTTE4NCAyMTdMMTcyIDM1MSIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjM0I4MkY2IiBzdHJva2Utd2lkdGg9IjEwMCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PHBhdGggZD0iTTMwMCAyMTdWMzA3UTMwMCAzNTUgMzQwIDM1NSIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjM0I4MkY2IiBzdHJva2Utd2lkdGg9IjEwMCIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PHBhdGggZD0iTTExNCAxNTNIMzY2IiBmaWxsPSJub25lIiBzdHJva2U9IiMzQjgyRjYiIHN0cm9rZS13aWR0aD0iMTQ4IiBzdHJva2UtbGluZWNhcD0icm91bmQiIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz48cGF0aCBkPSJNMTgyIDEyMUwyMjAgMTUzTDE4MiAxODUiIGZpbGw9Im5vbmUiIHN0cm9rZT0iI2ZmZmZmZiIgc3Ryb2tlLXdpZHRoPSIyNiIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PHJlY3QgeD0iMjYwIiB5PSIxMTUiIHdpZHRoPSI0MCIgaGVpZ2h0PSI3NiIgcng9IjIwIiBmaWxsPSIjMDcxNTJCIi8+PC9zdmc+Cg=="

export const CLI_CONTEXT_WINDOW = 262_144
export const CLI_MAX_OUTPUT = 32_768
export const CONSENT_VERSION = "4"

// free-pi-cli 的分模型窗口：官方 id 有对应窗口就用它（420K / 262K / 185K / 195K / 200K …），
// 查不到才回退基线 262,144。旧写法 Math.max(基线, 官方窗口) 会把 185K/195K/200K/131K
// 的小窗口全部抬回 262K，主程序按 262K 预算发请求会撞 context_ceiling。
const CLI_CONTEXT_WINDOWS = Object.freeze({
  particle: 420_000,
  "deepseek-v4-flash": 420_000,
  "deepseek-v4-pro": 420_000,
  "glm-5.3-flash": 420_000,
  "hy4-flash": 420_000,
  "ling-3.1-flash": 420_000,
  "solar-mini-4": 420_000,
  fusion: 420_000,
  "ling-3.0-tiny": 262_144,
  "ling-3.0-flash": 262_144,
  "qwen3.5-35b-darkbloom": 262_144,
  "gpt-oss-20b": 131_072,
  "qwen3.7-flash": 185_000,
  "gpt-6.2-astra": 195_000,
  "deepseek-v4.1-flash-1017-ultrafast": 200_000,
  "deepseek-v4.1-flash-600tps": 200_000,
  "abliterated-large-v2": 200_000,
})

export function contextWindowFor(modelId) {
  const id = String(modelId ?? "").trim().split("/").at(-1)
  const official = CLI_CONTEXT_WINDOWS[id]
    ?? (/^deepseek-v4\.1-flash/u.test(id) || /^deepseek-v4-flash/u.test(id) ? 420_000 : undefined)
  return Number(official) || CLI_CONTEXT_WINDOW
}

export const MODEL_INPUTS = Object.freeze({
  "deepseek-v4.1-flash": ["text", "image"],
  "glm-5.3-flash": ["text", "image", "video"],
  "kimi-k3.1-pro": ["text", "image", "video"],
  "mimo-v2.6-flash": ["text", "image", "audio", "video"],
})

const KNOWN_INPUTS = new Set(["text", "image", "audio", "video", "pdf"])

function normalizeInputs(value) {
  if (!Array.isArray(value)) return ["text"]
  const list = [...new Set(value.map((v) => String(v ?? "").toLowerCase()).filter((v) => KNOWN_INPUTS.has(v)))]
  return list.includes("text") ? list : ["text", ...list]
}

export const MODEL_DEFS = Object.freeze([
  { id: "particle", name: "Particle-1", free: true, default: true },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", free: true },
  { id: "glm-5.3-flash", name: "GLM 5.3 Flash", free: true },
  { id: "savant-1.4", name: "Savant 1.4", rate: "x24" },

  { id: "abliterated-large-flash", name: "Abliterated Large Flash · Defense", rate: "x24" },
  { id: "abliterated-large-v2", name: "Abliterated Large V2 · Defense", rate: "x73" },
  { id: "amazon-ergo-1.0", name: "Amazon Ergo 1.0", rate: "x4.3" },
  { id: "deepseek-v4.1-flash-1017-ultrafast", name: "DeepSeek V4.1 Flash 600tps", rate: "x0.5" },
  { id: "deepseek-v4.1-flash-abliterated", name: "DeepSeek V4.1 Flash Abliterated · Defense", rate: "x24" },
  { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", rate: "x5.9" },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon", rate: "x13" },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", rate: "x9.6" },
  { id: "gemini-4-neon", name: "Gemini 4 Neon", rate: "x19" },
  { id: "gemma-4-uncensored", name: "Gemma 4 Uncensored · Defense", rate: "x24" },
  { id: "glm-4.7-flash-heretic", name: "GLM 4.7 Flash Heretic · Defense", rate: "x24" },
  { id: "glm-5.4", name: "GLM 5.4", rate: "x9.2" },
  { id: "gpt-6.2-astra", name: "GPT-6.2 Astra", rate: "x51" },
  { id: "gpt-6.3-astra", name: "GPT-6.3 Astra", free: true },
  { id: "gpt-oss-20b", name: "GPT-OSS 20B", rate: "x0.2" },
  { id: "hy4-flash", name: "Hy4 Flash", rate: "x0.2" },
  { id: "inkling-2-mini", name: "Inkling 2 Mini", rate: "x0.5" },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro · premium credits", rate: "x15" },
  { id: "ling-3.0-flash", name: "Ling 3.0 Flash", rate: "x0.1" },
  { id: "ling-3.1-flash", name: "Ling 3.1 Flash", rate: "x0.3" },
  { id: "mimo-v2.6-flash", name: "MiMo V2.6 Flash (Xiaomi)", rate: "x0.6" },
  { id: "qwen3.5-35b-darkbloom", name: "Qwen3.5 35B (Darkbloom)", rate: "x1.6" },
  { id: "qwen3.6-plus-uncensored", name: "Qwen 3.6 Plus Uncensored · Defense", rate: "x24" },
  { id: "qwen3.7-flash", name: "Qwen 3.7 Flash", rate: "x0.7" },
  { id: "qwen4-35b-a3b", name: "Qwen4 35B A3B", rate: "x0.3" },
  { id: "solar-mini-4", name: "Solar Mini 4", rate: "x0.3" },
  { id: "solar-pro-4", name: "Solar Pro 4", rate: "x0.9" },
  { id: "ultra-ultra-fast-credits", name: "Ultra Ultra Fast · credits", rate: "x2.6" },
  { id: "uncensored-1.2", name: "Uncensored 1.2 · Defense", rate: "x24" },
])

export function modelEntry(def) {
  const inputs = def.inputs ? normalizeInputs(def.inputs) : (MODEL_INPUTS[def.id] ?? ["text"])
  const flags = {
    text: inputs.includes("text"),
    image: inputs.includes("image"),
    audio: inputs.includes("audio"),
    video: inputs.includes("video"),
    pdf: inputs.includes("pdf"),
  }
  const attachment = flags.image || flags.audio || flags.video || flags.pdf

  return {
    id: def.id,
    name: def.name || def.id,
    api: { id: def.id, url: BASE, npm: SDK },
    status: "active",
    free: def.free === true,
    ...(def.rate ? { rate: def.rate } : {}),
    ...(def.default ? { default: true } : {}),
    limit: { context: contextWindowFor(def.id), output: CLI_MAX_OUTPUT },
    tool_call: true,
    toolcall: true,
    attachment,
    modalities: { input: [...inputs], output: ["text"] },
    capabilities: {
      temperature: true,
      reasoning: true,
      toolcall: true,
      attachment,
      input: { ...flags },
      // R19-B9：output 五类布尔齐全，避免宿主回退 models.dev 投票误判能力
    output: { text: true, image: false, audio: false, video: false, pdf: false },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  }
}

function modelEntries() {
  const out = {}
  for (const def of MODEL_DEFS) out[def.id] = modelEntry(def)
  return out
}

export function modelsForConfig() {
  return modelEntries()
}

export const modelsForProvider = modelsForConfig

export function stripModelPrefix(model) {
  const raw = String(model ?? "").trim()
  return raw.startsWith(`${PROVIDER}/`) ? raw.slice(PROVIDER.length + 1) : raw
}
