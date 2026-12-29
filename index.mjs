import { createRequire } from "node:module"

import {
  API_KEY_DASHBOARD,
  BASE,
  CONSENT_VERSION,
  ICON,
  INFERENCE_BASE,
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  modelsForConfig,
  modelsForProvider,
} from "./src/provider.mjs"
import { resolveBrowserLogin } from "./src/browser-login.mjs"
import { completeLogin, isApiKeyToken, startConnectFlow, startDeviceFlow, tokenOf } from "./src/auth.mjs"
import { createClient } from "./src/client.mjs"
import { createAdKeeper } from "./src/ads.mjs"
import { sharedCheckinKeeper } from "./src/checkin.mjs"
import { createUsageReader } from "./src/usage.mjs"
import { createCatalogReader } from "./src/catalog.mjs"
import { createRelay } from "./src/relay.mjs"
import { createDshBar } from "./src/dsh-bar.mjs"
import { CODES, errorResponse } from "./src/errors.mjs"

const PKG = createRequire(import.meta.url)("./package.json")
const VERSION = PKG.version
const PROVIDER_WEBSITE = PKG.magpie.providers.freepi.website

function errorText(error) {
  return String(error?.message ?? error ?? "登录失败")
}

export const FreePiPlugin = async (ctx = {}, options = {}) => {
  const fetchImpl = typeof options?.fetch === "function" ? options.fetch : globalThis.fetch
  const client = createClient({ fetchImpl })
  const logger = typeof options?.logger === "function"
    ? options.logger
    : (entry) => {
        try {
          ctx?.client?.app?.log?.(entry)
        } catch {
          // 没有日志通道就算了
        }
      }
  const adKeeper = createAdKeeper({ client, fetchImpl, logger })
  const catalogReader = createCatalogReader({ client })
  // 宿主每请求冷启动插件实例：签到器 / DSH 心跳器都跨实例共享（globalThis 注册表），
  // 否则每个请求都会多一份定时器并重复 claim/beat。
  const checkinKeeper = sharedCheckinKeeper({ client, catalogReader, logger })
  const usageReader = createUsageReader({ client, adKeeper })
  const dshBar = createDshBar({
    fetchImpl,
    logger: (message) => {
      if (typeof options?.log === "function") options.log(message)
      else logger({ service: "freepi-dsh", level: "info", message: String(message) })
    },
  })
  const complete = (token) => completeLogin(token, { client, adKeeper })
  const loginCallback = (loadToken) => async (_value, { signal } = {}) => {
    try {
      return await complete(await loadToken(signal))
    } catch (error) {
      return { type: "failed", error: errorText(error) }
    }
  }

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: SDK,
        api: BASE,
        models: modelsForConfig(),
        searches: false,
      }
      cfg.provider[PROVIDER].website ??= PROVIDER_WEBSITE
    },

    auth: {
      provider: PROVIDER,
      icon: ICON,
      maxConcurrency: 1,

      methods: [
        {
          type: "oauth",
          label: "GitHub 设备码登录（推荐）",
          async authorize() {
            const flow = await startDeviceFlow({ client })
            // 预提交条款同意；失败不阻断——waitForToken 遇到 consent_required 会自动补提交重试
            client.consent(flow.sessionId, CONSENT_VERSION).catch(() => {})
            return {
              url: flow.verificationUriComplete || flow.verificationUri,
              opened: false,
              method: "auto",
              instructions: flow.userCode
                ? `已打开 GitHub 授权页：输入代码 ${flow.userCode} 并确认。授权后会自动完成登录，不需要回来粘贴任何东西。`
                : "请在打开的 GitHub 页面完成授权；完成后会自动登录。",
              callback: loginCallback((signal) => flow.waitForToken({ signal })),
            }
          },
        },

        {
          type: "oauth",
          label: "读取浏览器登录态（Chrome / Edge / Brave）",
          async authorize(_inputs, { signal } = {}) {
            const found = await resolveBrowserLogin({ client, signal })

            if (found.kind === "token") {
              const label = found.source?.label || `浏览器（${found.source?.origin || "本地凭据"}）`
              return {
                url: "",
                opened: true,
                method: "auto",
                instructions: `已从${label}读取 FreePi 登录态，正在验证…`,
                callback: loginCallback(async () => found.token),
              }
            }

            // 浏览器已登录 freepi.ai：走官网网页连接，用现有 Clerk 会话换取 API JWT，不需要 GitHub 设备码。
            if (found.kind === "connect") {
              const flow = await startConnectFlow({ client, browserCookie: found.cookie, signal })
              if (flow.silent) {
                return {
                  url: "",
                  opened: true,
                  method: "auto",
                  instructions: "已通过浏览器登录态静默换取 FreePi 凭据，正在验证…",
                  callback: loginCallback((sig) => flow.waitForToken({ signal: sig })),
                }
              }
              return {
                url: flow.url,
                opened: false,
                method: "auto",
                instructions: "已打开 freepi.ai 连接页：你已在浏览器登录，点一下「Connect」即可完成登录，无需 GitHub 授权码。",
                callback: loginCallback((sig) => flow.waitForToken({ signal: sig })),
              }
            }

            // 本机没有已登录的浏览器会话，才回退 GitHub 设备码流程。
            const flow = await startDeviceFlow({ client })
            client.consent(flow.sessionId, CONSENT_VERSION).catch(() => {})
            return {
              url: flow.verificationUriComplete || flow.verificationUri,
              opened: false,
              method: "auto",
              instructions: flow.userCode
                ? `未在浏览器找到已登录的 FreePi 会话，已打开 GitHub 授权页：输入代码 ${flow.userCode} 并确认，完成后自动登录。`
                : "未在浏览器找到已登录的 FreePi 会话，请在打开的 GitHub 页面完成授权。",
              callback: loginCallback((sig) => flow.waitForToken({ signal: sig })),
            }
          },
        },

        {
          type: "oauth",
          label: "粘贴 Bearer token / API key",
          get prompts() {
            return [{
              type: "text",
              key: "token",
              message: "粘贴 FreePi API key（https://freepi.ai/dashboard/api）或 CLI JWT",
              placeholder: "eyJhbGciOiJIUzI1NiJ9...",
              validate: (value) => (String(value ?? "").trim().length >= 20 ? undefined : "token 太短"),
            }]
          },
          async authorize(inputs) {
            const token = String(inputs?.token ?? "").trim()
            if (!token) throw new Error("token 为空")
            return {
              url: "",
              opened: true,
              method: "auto",
              instructions: isApiKeyToken(token)
                ? "正在向 FreePi Inference API 验证 API key…"
                : "正在向 free-pi 验证 token…",
              callback: loginCallback(async () => token),
            }
          },
        },
      ],


      async loader(getAuth) {
        const auth = await getAuth()
        const jwtMode = Boolean(tokenOf(auth)) && !isApiKeyToken(tokenOf(auth))
        const loaderBase = {
          baseURL: jwtMode ? BASE : INFERENCE_BASE,
          apiKey: "",
        }
        if (!tokenOf(auth)) {
          return {
            ...loaderBase,
            fetch: async () => errorResponse(401, CODES.signInRequired, "还没有登录 free-pi"),
          }
        }
        if (jwtMode) {
          adKeeper.kick(auth)
          checkinKeeper.kick(getAuth)
        }

        return {
          ...loaderBase,
          fetch: createRelay({
            getAuth,
            client,
            adKeeper,
            catalogReader,
            dshBar,
            ...(options?.sleepImpl ? { sleepImpl: options.sleepImpl } : {}),
          }),
        }
      },

      async usage(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch {
          return { error: "读取登录态失败", windows: [] }
        }
        const token = tokenOf(auth)
        if (!token) return { error: "还没有登录 free-pi", windows: [] }
        if (isApiKeyToken(token)) {
          return { error: `FreePi API key 模式：额度与签到请在 ${API_KEY_DASHBOARD} 查看`, windows: [] }
        }
        checkinKeeper.kick(getAuth)
        return usageReader.read(auth)
      },
    },

    provider: {
      id: PROVIDER,
      async models(_fallback, { auth } = {}) {
        const token = auth && tokenOf(auth)
        if (token && !isApiKeyToken(token)) {
          adKeeper.kick(auth)
          checkinKeeper.kick()
          const models = await catalogReader.read(auth)
          if (models && Object.keys(models).length > 0) return models
        }
        return modelsForProvider()
      },
    },
  }
}
