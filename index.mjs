import { readFileSync } from "node:fs"
import { createRequire } from "node:module"

import {
  BASE,
  CONSENT_VERSION,
  ICON,
  PROVIDER,
  PROVIDER_NAME,
  SDK,
  modelsForConfig,
  modelsForProvider,
} from "./src/provider.mjs"
import { findBrowserToken } from "./src/browser-login.mjs"
import { completeLogin, startDeviceFlow, tokenOf } from "./src/auth.mjs"
import { createClient } from "./src/client.mjs"
import { createAdKeeper } from "./src/ads.mjs"
import { createCheckinKeeper } from "./src/checkin.mjs"
import { createUsageReader } from "./src/usage.mjs"
import { createCatalogReader } from "./src/catalog.mjs"
import { createRelay } from "./src/relay.mjs"
import { CODES, errorResponse } from "./src/errors.mjs"

const VERSION = createRequire(import.meta.url)("./package.json").version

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
  const checkinKeeper = createCheckinKeeper({ client, catalogReader, logger })
  const usageReader = createUsageReader({ client, adKeeper })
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
      const PROVIDER_WEBSITE = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).magpie.providers.freepi.website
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
            try {
              const { token, source } = await findBrowserToken({ client, signal })
              return {
                url: "",
                opened: true,
                method: "auto",
                instructions: `已从浏览器（${source.origin}）读取 FreePi 登录态，正在验证…`,
                callback: loginCallback(async () => token),
              }
            } catch (error) {
              if (signal?.aborted || error?.name === "AbortError") throw error
              // 网页端用 Clerk 会话，API 只认 GitHub 设备码签发的 JWT；
              // 浏览器已登录 GitHub 时，打开设备码授权页即可一键完成，无需再粘贴 token。
              const flow = await startDeviceFlow({ client })
              client.consent(flow.sessionId, CONSENT_VERSION).catch(() => {})
              return {
                url: flow.verificationUriComplete || flow.verificationUri,
                opened: false,
                method: "auto",
                instructions: flow.userCode
                  ? `浏览器本地会话不能直接用于 FreePi API，已打开 GitHub 授权页：输入代码 ${flow.userCode} 并确认，完成后自动登录。`
                  : "浏览器本地会话不能直接用于 FreePi API，请在打开的 GitHub 页面完成授权。",
                callback: loginCallback((sig) => flow.waitForToken({ signal: sig })),
              }
            }
          },
        },

        {
          type: "oauth",
          label: "粘贴 Bearer token",
          get prompts() {
            return [{
              type: "text",
              key: "token",
              message: "粘贴 free-pi 的 Bearer token",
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
              instructions: "正在向 free-pi 验证 token…",
              callback: loginCallback(async () => token),
            }
          },
        },
      ],


      async loader(getAuth) {
        const auth = await getAuth()
        const loaderBase = {
          baseURL: BASE,
          apiKey: "",
          headers: { "user-agent": `magpie-freepi/${VERSION}` },
        }
        if (!tokenOf(auth)) {
          return {
            ...loaderBase,
            fetch: async () => errorResponse(401, CODES.signInRequired, "还没有登录 free-pi"),
          }
        }
        adKeeper.kick(auth)
        checkinKeeper.kick(getAuth)

        return {
          ...loaderBase,
          fetch: createRelay({ getAuth, client, adKeeper, catalogReader }),
        }
      },

      async usage(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch {
          return { error: "读取登录态失败", windows: [] }
        }
        if (tokenOf(auth)) checkinKeeper.kick(getAuth)
        return usageReader.read(auth)
      },
    },

    provider: {
      id: PROVIDER,
      async models(_fallback, { auth } = {}) {
        if (auth && tokenOf(auth)) {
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
