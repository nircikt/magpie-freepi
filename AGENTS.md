# AGENTS.md —— 给 AI 执行者的入口

这个仓库只做一件事：把 free-pi（`api.freepi.ai`）的免费模型池接进 magpie，
取代早期的 Python 反代（原 `freepi-proxy/` 已删除）。

## 命令

```bash
npm test          # 135 个单元测试
npm run check     # 入口唯一函数 / 模型能力布尔值 / 无本机路径
npm run probe     # 真机探测（花少量额度）
# FREEPI_TOKEN=... node scripts/probe-live.mjs
# node scripts/probe-live.mjs --accounts <accounts.json | plugin-auth.json>
```

## 六条不能改坏的规则

1. **广告按 CLI 的 turn 节奏**：session start 取一条 `banner` +
   `/ads/impression`；启动后的第一条用户消息复用这条 launch banner（60 分钟内），
   之后每个新用户消息取一条 `banner`；每 5 个用户轮次再取一条 `inline`；banner 是
   Gravity 时跳过 inline。没有 150s 定时器，也没有定时退避 —— 全部在 `src/ads.mjs`。
2. **`maxConcurrency: 1`**：服务端同一账号只允许 1 个并发请求。多账号是 magpie 的事，
   不要把插件改成内部账号池 —— 那样会绕过 magpie 的额度路由。
3. **429 与 401 的语义不能混**：
   - `401` → `session_expired`，让 magpie 标记账号；
   - `429 concurrent` → 同账号短退避重试，耗尽后回 `429 rate_limited`，让 magpie 换号；
   - `429/409 concurrent_session` → `/session/reset` 后重试；
   - `402/403/429 ads_required` → 同步补刷广告后重试。
4. **成功的流式 Response 只透传不缓冲**：`src/relay.mjs` 对 200+SSE 用旁路看门狗逐块转发
   （不读干、不改写），空闲超 120s 才中断；200+非 SSE（JSON 错误信封）必须解 body 归一，
   不能当流透传（A1）。只有非 200 才读文本拿 code/message。
5. **没有 refresh 端点**：token 是 90 天 JWT。不要伪造续期；过期后 401 即可。
6. **模型表来自官方 CLI 的 `/client-version`**：`src/catalog.mjs` 调
   `GET /client-version`，按 `free` / `usage_x` / `section` / `note` 生成条目，
   过滤 `unavailable: true`（当前是 2 个 Gemini）。拉不到才回退
   `src/provider.mjs` 的 `MODEL_DEFS`（33 个可用模型，与 2026-12-11 live 对齐）。上下文/输出/reasoning/工具/成本
   按 CLI：**context 按 `contextWindowFor` 分模型窗口（420K / 262K / 185K / 195K / 200K，未知回退 262,144）/ output 32768 / reasoning=true / 工具由 agent 提供 / cost 0**。
   **输入模态不照抄 CLI 的 text**（它走自己的 vision 工具）：`MODEL_INPUTS` 里 4 个模型
   支持图片/视频/音频，其余 text-only。`free` 只给目录里 `free: true` 的 4 个，其余用
   `rate: "xN"`；不要自己从倍率反推免费。

## 0.2.0 新增约束（不要改坏）

7. **版本协商**：`src/state.mjs` 的 globalThis 共享态记 `/client-version` 的 min/latest；
   relay/checkin 发 `x-client-version = max(CLIENT_VERSION, min)`。不要硬编码低于 min。
8. **POST 不重试**：relay 对连接层错误不重试；直接 503 交宿主，重发会撞单并发。
9. **签到落盘 + 并发闸门**：`signedDate` 按 uid 写 magpie 配置目录 `freepi-checkin.json`（跨冷启动去重，多账号互不覆盖）；relay 与 checkin 共用 globalThis inflight，relay 在途时签到跳过。签到模型取目录首个 `free: true`，目录不可用回退 `particle`。测试用 `stateDir` 隔离磁盘。
10. **图片 403 → 请求级 400**：账号 tier 不支持图片时先摘掉图片片段重发一次，仍失败按 400 返回；不整账号 backoff、不搁置模型。
11. **共享态跨冷启动**：广告账号态、额度缓存/负缓存、目录缓存/负缓存均经 `state.mjs` 的 `sharedMap` 放 globalThis；宿主每次请求重建插件实例时不丢 launch banner 去重与 5 轮 inline 节奏。
12. **归一化必发**：`relay.mjs` 始终发送 `JSON.stringify(normalizeChatBody(body))`，无 `freepi/` 前缀的常规调用也不能回退到原始 text。

## 0.2.14 新增约束（浏览器登录，不要改坏）

13. **浏览器登录只认 FreePi API token**：`src/browser-login.mjs` 解析本地 Chromium
    系 profile 的 Local Storage，只提取 FreePi 的 `auth_token`，再用 `/me` 验活。
    free-pi 网页端走 Clerk 会话（`__clerk_protect_st:clerk.freepi.ai`），该凭据
    API 不认，必须明确提示并回退设备码登录，不能当成登录成功。
14. **登录方式不改并发语义**：浏览器登录与设备码登录共用同一条 token 落地路径
    （`completeLogin` + 广告/额度初始化），不要另造一套绕过 `maxConcurrency: 1`
    或广告/签到保活的通道。

## 0.2.15 新增约束（官方 DSH 客户端身份，不要改坏）

15. **优先走官方 DSH 广告条协议**：`src/dsh-bar.mjs` 复用 `$DSH_HOME/freepi-install.json`
    的 `fpi_...` 安装密钥，用已登录的 GitHub JWT 调 `/dsh/frame/claim` 与 `/dsh/frame/beat`，
    再以 `x-freepi-client: dsh` + `x-freepi-client-version: 0.1.0-beta.3` +
    `authorization: Bearer fpi_...` 发 chat。任一步失败静默回退原有 JWT 路径，
    `FREEPI_API_KEY` / paste-key 模式不走此路径。

## 0.2.16 新增约束（稳定性修复，不要改坏）

16. **DSH 心跳器跨冷启动共享**：`src/dsh-bar.mjs` 把 claim/beat 状态与心跳定时器按 token 放进 globalThis 注册表（`resetDshBars()` 仅测试用），`ensure({ getAuth, force })` 60s 缓存 + 30s 失败负缓存 + inflight 合并；`index.mjs` 必须传入 `fetchImpl` 并复用同一个 `dshBar` 实例。不要再把 `createDshBar` 放进 `loader()` 里按请求重建。
17. **DSH 身份 401 不直接判账号过期**：`relay.mjs` 遇到 DSH 身份 chat 401 时先回退 JWT 重发一次，仍 401 才回 `session_expired`；DSH 的 `fpi_` 密钥被拒不代表 JWT 坏了。
18. **签到器也跨实例共享**：`sharedCheckinKeeper` 单例存放 `sharedMap("checkinKeeper")`，定时器/loaders/去重全进程一份。
19. **`inferenceChat` 返回原始 `Response`**：API key 流式路径直接 `watchStream(res)` 透传，禁止在 client 里 `res.text()` 缓冲；流式 fetch 用「仅等响应头」超时（`bodyTimeout: false`），响应体交给 120s 空闲看门狗。
20. **上下文窗口 = 官方 id 窗口优先，未知才回退 262,144**：不要再用 `Math.max(CLI_CONTEXT_WINDOW, official)` 把小窗口抬高。
21. **安装密钥损坏可自愈**：`loadInstallSecret` 遇到坏 JSON 用 tmp+rename 原子覆盖，不再 ENOENT 抛错让 DSH 永久回退。
22. **浏览器登录只扫一遍 LevelDB**：`scanBrowserStorage` 一次产出 pairs，token / API key / Clerk 信号复用；mtime 截止 90 天（匹配 JWT 有效期）。
23. **`error.type` 按状态码分类**（401 authentication_error / 429 rate_limit_error / 400·403·404·409·499·501 invalid_request_error / 其余 upstream_error）；`user-agent: magpie-freepi/<版本>` 统一由 `client.mjs` 添加。

## 0.2.17 新增约束（连接层重试，不要改坏）

24. **连接层失败才重试，已收到 HTTP 响应绝不重试**：`relay.mjs` 的 `sendWithRetry` 在 `client.chat` 直接抛错（没收到任何响应头：ECONNRESET / ECONNREFUSED 等建连阶段断连）时，`sessionReset` 后按 `NET_RETRY_WAIT_MS = [800, 2000]` 最多补 2 次（`netRetries` 独立计数，不吃 `maxAttempts` 的其它语义）；超时（504）不重试。`sendWithApiKey` 同款 2 次退避重试、不做 sessionReset。

## 文件

| 文件 | 管什么 |
|---|---|
| `index.mjs` | 钩子装配，不放协议细节 |
| `src/provider.mjs` | 地址、模型事实、图标 |
| `src/auth.mjs` | JWT、身份、设备码登录 |
| `src/browser-login.mjs` | 读取 Chrome/Edge/Brave/Chromium 的 Local Storage 登录态 |
| `src/client.mjs` | 所有 HTTP 请求的唯一出口与公共请求头 |
| `src/ads.mjs` | 广告保活调度器（按 token 记账） |
| `src/catalog.mjs` | `/client-version` 目录拉取、缓存、映射 |
| `src/relay.mjs` | 对话转发、重试、流式透传 |
| `src/usage.mjs` | `/me` → 额度窗口 |
| `src/errors.mjs` | 错误码与 OpenAI 形状错误体 |

## 官方 CLI（free-pi-cli 0.6.45）逆向要点

- 模型目录：`GET /client-version`（Bearer 可选，头 `x-freepi-cost-exp: 1`）→ `models[]`，每项
  `{id, name, display_name, free, usage_x, section?, note?, unavailable?, stats_id?}`；
  CLI 用 `section === "defense"` 把 Defense 拆成第二个 provider。
- 默认模型：CLI 用 `models[0].id`（当前目录第一条 main 是 `particle`）；插件同样按
  目录第一条 main 标 `default`，静态兜底也把 `particle` 放第一。
- provider 配置：`baseUrl = api.freepi.ai/v1`，请求头 `x-session-id` +
  `x-client-version`（0.6.45；服务端最低 0.6.21）、`x-ad-context: none`，模型 `maxTokens=32768`、
  `input=["text"]`、`reasoning=true`、`cost=0`，`contextWindow` 按 `contextWindowFor` 分模型取值。⚠ 这是 CLI 的 agent 配置；Magpie 直接
  透传图片，所以插件按 `MODEL_INPUTS` 给 4 个模型标了图片/视频/音频。
- `/model_requires_credits`（young 账号用 Kimi）：映射 429，让宿主换 established 账号。
- 2026-11-18 目录：18 个可用模型，新增 `hy4-flash`（x0.2）；Kimi 变 `premium credits`（x22），
  ultrafast 变 `DeepSeek V4.1 Flash 600tps`（x1.6）。
- 2026-11-22 目录：28 个可用模型，新增 Gemini 4 Carbon/Hydrogen/Neon、GPT-6.2 Astra、
  GPT-OSS 20B、Inkling 2 Mini、Ling 3.0/3.1 Flash、Qwen 3.7 Flash、Solar Mini 4；
  静态兜底与实时目录同步更新。
- 每个对话请求还会带 `x-turn-id`（turn UUID）；广告 `/ads/next` 带
  `x-turn-id` + `x-client-os/arch/timezone/locale`，`/ads/impression` 带 `x-session-id`。
- Gravity 广告：先 GET `imp_url`（只允许 `https://*.trygravity.ai|com`），
  成功发起后 `/ads/impression` 才带 `imp_fired: true`；其它来源省略该字段。
- 首次登录：设备码建立 session 后先 `POST /auth/consent`（`consent_version: "4"`）
  再轮询 `/auth/token`；新账号没有 consent 会拿到 `consent_required`。
  条款文本写在 README「登录与条款」，插件 UI 不再弹同意问题。
- 错误码词表里有 `context_ceiling`、`context_too_long`、`hourly_ceiling`、
  `rolling_cap`、`global_cap`、`queue_wait`、`daily_cap`、`concurrent`,
  `concurrent_session`、`ads_required`、`upgrade_required` 等；插件目前只
  特殊处理 concurrent / concurrent_session / ads_required，其余按 429/上游原文透传。

## 本机现状

- 安装方式：`magpie plugin add github:nircikt/magpie-freepi#v0.2.17`（GitHub Release 安装；旧的 path 安装 `D:\DSH NEXT\...` 已过时）。
- provider id：`freepi`；模型前缀：`freepi/<model>`。
- 已用本机 token 登录，卡片账号 `999AAAXXX`；旧 `freepi-proxy/accounts.json` 已删除。
- 与 Python 反代同时跑同一个 token 会互相抢并发；调试时只留一个。
- 本机 `~/.dsh/freepi-install.json` 合法存在 → DSH 身份链路启用；心跳由 globalThis 注册表保证每账号只有一份。

## 上游协议要点（2026-11-12 实测）

见 `README.md` 与 `src/client.mjs` 的注释。关键端点：

```
POST /auth/github/device   → { session_id, user_code, verification_uri_complete, interval, expires_in }
POST /auth/token           → { token } / { code: "authorization_pending" }
GET  /me                   → { handle, tier, allowance_credits, remaining_credits_today, refill_at }
GET  /ads/next?slot=...    → { ad_id, click_token, ... }
POST /ads/impression       → { ok: true }
POST /session/reset        → { released }
POST /v1/chat/completions  → OpenAI 兼容
```

`code` 字段在错误 body 的顶层（`{"code":"concurrent",...}`），不是只在 `error.code` 里；
`src/relay.mjs` 两个位置都读。
