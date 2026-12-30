# Changelog

## 0.2.17 — 2026-12-30

- **连接层瞬时断连（ECONNRESET）有限重试**：macOS/Windows 上实测 `api.freepi.ai` 会在 30–60 秒窗口内对建连阶段直接 RST（2026-12-30 12:16:36–12:17:05 四连 503 `ECONNRESET … closed the connection before it answered`，每次 5–10 秒后失败，12:19 自愈）。旧实现「POST 连接层错误一律不重试」把瞬时抖动放大成整轮失败。现 `relay.mjs` 在 fetch 直接抛错（没收到任何 HTTP 响应）时：先 `sessionReset` 清掉可能被半开请求占住的账号会话，再按 800ms / 2000ms 退避最多补 2 次；超时（504）与已收到 HTTP 响应的路径不受影响，重试用尽仍回 503 并标注「已重试 N 次」。API key 走 Inference API 的路径同样加这 2 次连接重试（无需 sessionReset）。
- 新增 3 条回归测试（连接错误第二次成功、重试上限与 sessionReset 次数、超时 504 不重试），测试 135 → 137，全部通过。

## 0.2.16 — 2026-12-30

- **DSH 心跳器跨冷启动共享**：`createDshBar` 不再放在 `loader()` 里按请求重建；claim/beat 状态与心跳定时器按 token 存进 globalThis 注册表（`__freepiDshRegistryV1`），每个账号只 claim 一次 + 一条心跳（60s 就绪缓存、30s 失败负缓存、inflight 合并）。`index.mjs` 传入 `options.fetch` 的 `fetchImpl`（测试可拦截）；心跳遇 401/`unknown_install` 自动重新 claim；`resetDshBars()` 清定时器（重复请求不再累积 3s beat 循环）。
- **DSH 身份 chat 401 回退 JWT**：DSH 密钥被拒时先回退 JWT 重发一次，仍 401 才报 `session_expired`，不把有效账号标过期。
- **损坏的 `freepi-install.json` 自愈**：`loadInstallSecret` 遇到坏 JSON / 非法 secret 用临时文件 + rename 原子覆盖，不再 ENOENT 抛错导致 DSH 路径永久回退。
- **API key 流式修复**：`inferenceChat` 改为返回原始 `Response`（不再 `res.text()` 整段缓冲）；`sendWithApiKey` 流式直接 `watchStream(res)` 透传，非流式才读 body 做错误信封归一。
- **流式超时语义**：`CHAT_TIMEOUT_MS` 对流式只覆盖到响应头（`bodyTimeout: false`，拿到 Response 即清计时器），响应体交给 120s 空闲看门狗；活跃长流不再被 600s 总时长硬切。
- **上下文窗口修正**：`contextWindowFor` 改为「官方 id 窗口优先，未知回退 262,144」，修复 `Math.max` 把 `gpt-oss-20b`(131K)/`qwen3.7-flash`(185K)/`gpt-6.2-astra`(195K)/`deepseek-v4.1-flash-1017-ultrafast`·`600tps`/`abliterated-large-v2`(200K) 抬回 262K 的问题。
- **签到器跨冷启动共享**：新增 `sharedCheckinKeeper`（`sharedMap("checkinKeeper")` 单例），定时器/loaders/去重/attempts 全进程一份；`checkin.mjs` 复用 `ids.mjs` 的 `newTurnId`。
- **浏览器登录优化**：新增 `scanBrowserStorage` 一次扫描 LevelDB，token / API key / Clerk 信号复用同一份结果（不再扫 3 遍）；mtime 截止 30 天 → 90 天（匹配 JWT 有效期）。
- **错误体与请求头**：`error.type` 按状态码分类（authentication_error / rate_limit_error / invalid_request_error / upstream_error）；`client.mjs` 统一加 `user-agent: magpie-freepi/<版本>`；删除 loader 里未生效的 `headers` 与重复 rethrow；`config` 不再每次 `readFileSync` package.json。
- **落盘原子化**：`saveSignedDate` 用临时文件 + rename，避免写一半留下坏 JSON。
- **工具链与文档**：新增 `tests/dsh-bar.test.mjs` 扩充（共享/负缓存/心跳 401/损坏文件/401 回退等）、推理流式、上下文窗口、签到共享测试；测试 124 → 135，全部通过；`scripts/check.mjs` 增加 README tag pin / CHANGELOG 顶部版本 / 文档 CLI 版本漂移检查；`publish.yml` 发版前跑 `npm run check`；README pin 升到 `v0.2.16`，同步 `AGENTS.md`、`docs/protocol.md`、`ERROR-CODES.md`（CLI 0.6.45、33 个模型、分模型窗口、DSH 章节）。

## 0.2.15 — 2026-12-30

- 逆向复刻官方 `dsh-free-pi-official` 的「安装密钥 + 广告条在线心跳」协议：复用 `$DSH_HOME/freepi-install.json` 的 `fpi_...` 安装密钥，用已有 GitHub JWT 调 `/dsh/frame/claim` 与 `/dsh/frame/beat`，chat 以官方 DSH 身份（`x-freepi-client: dsh`、`x-freepi-client-version: 0.1.0-beta.3`）发送，非流式与流式均实测 200；任一步失败静默回退原 JWT 路径。
- 遇到上游短时限流/灰度拒绝时按 5/12/20/25 秒 pacing 重试并换 `x-turn-id`，覆盖约 1 分钟的限流窗口（`retry-after: 60`）；同时保留 `FREEPI_API_KEY` / Inference API key 路径。测试 121 → 124，全部通过。

## 0.2.14-hotfix2 — 2026-12-29

- 适配 FreePi 对非官方客户端的限制：支持 [freepi.ai/dashboard/api](https://freepi.ai/dashboard/api) 签发的 Inference API key，chat 可走官方 `https://inference.freepi.ai/v1`（`isJwtToken` / `isApiKeyToken` 自动区分 API key 与 CLI JWT；API key 用 `/v1/models` 验活，不刷广告、不签到、不发 CLI 专有头）。
- 设置 `FREEPI_API_KEY` 后直接优先走 Inference API；CLI JWT 撞到 426/503「unofficial Freepi client」时自动切换或给出明确 API key 指引，不再锁号 1 小时（`retry-after: 5` + `X-Magpie-Sign-In: kept`）。
- `CLIENT_VERSION` 升到 `0.6.45`，避免冷启动首请求因旧版本被 426 拒绝；浏览器登录态解析优先读取 `FREEPI_API_KEY` / 本地 api-key 文件 / Local Storage 中的 API key。测试 114 → 120，全部通过。

## 0.2.14-hotfix — 2026-12-29

- 重写「读取浏览器登录态」：扩大 Local Storage 键名/JSON 字段匹配，新增 `~/.free-pi/agent/credentials.json`（free-pi-cli）与 `FREEPI_TOKEN` / `FREEPI_API_KEY` 环境变量来源，全部经 `/me` 验活后直接登录。
- 修复「浏览器已登录但插件读不到」：网页端 Clerk 会话的 `v1.` 完整性令牌不能当 API Bearer token；检测到浏览器已登录标记时不再回退 GitHub 设备码，改用 freepi.ai 官方网页连接（`/auth/connect/start` → `connect#...&from=dsh` → `/auth/connect/poll`）换取 API JWT。若浏览器开启 CDP 或设置了 `FREEPI_BROWSER_CDP_URL`，读取 `__session` Cookie 后静默批准，全程无交互。
- 仅在本机完全没有浏览器登录痕迹时才保留 GitHub 设备码兜底。测试 109 → 114，全部通过。

## 0.2.14 — 2026-12-29

- 新增浏览器登录方式：直接读取本地 Chrome / Edge / Brave / Chromium 的 Local Storage，提取 FreePi `auth_token` 并用 `/me` 验活后完成登录，与设备码 / 粘贴 token 并列。
- 浏览器只有 Clerk 网页会话（`__clerk_protect_st:clerk.freepi.ai`）时，明确回退到 GitHub 设备码流程并预填 user code，不会把网页会话当成有效 API 凭据。
- 同步 `README.md` / `AGENTS.md` / `docs/protocol.md`；新增 7 项测试，测试数 102 → 109，全部通过。

## 0.2.13 — 2026-12-29

- 修复额度卡片崩溃：`/me` 返回 403/5xx 等非 401 错误时，失败缓存分支引用未定义的 `failTtlMs` 抛 `ReferenceError`，导致 `usage()` 钩子异常、负缓存从不生效。现补 `failTtlMs = 5_000` 默认参数并覆盖失败路径测试。
- 修复请求体归一化被绕过：无 `freepi/` 前缀（Magpie 常规调用）时 `bodyText` 仍取原始文本，`developer → system`、`max_completion_tokens → max_tokens`、`reasoning_content → reasoning` 全被跳过。现始终发送归一化后的 body，并补无前缀接线测试。
- 修复多账号每日签到：原 `getAuth`/`uid`/`inFlight` 为单值，只覆盖最后一个账号；同时顶层 `signedDate` 旧格式回退会让 A 账号签到把 B 账号误判成已签到。现按账号分桶加载器与 inflight，并只在旧版无 `accounts` 文件或 uid 未知时回退顶层日期。
- 签到模型改为从动态目录取首个 `free: true` 模型（失败回退 `particle`），不再写死模型 ID。
- 广告、额度、目录缓存迁入 `globalThis` 共享态，宿主冷启动重建插件实例时不丢（launch banner 去重、5 轮 inline 节奏、负缓存稳定）。
- 目录若带输入模态字段（`input_modalities` / `modalities.input` / `capabilities.input`）动态补齐能力，缺失时沿用已验证 `MODEL_INPUTS` 表。
- 收窄 `account_review` 判据：仅认业务码或明确「account is under review」文案，普通 429 的 `contact support` 不再被误判成一天冷却。
- 同步 `docs/protocol.md` / `AGENTS.md` 的协议与测试数说明，规范源码行尾；测试 94 → 102，全部通过。

## 0.2.12 — 2026-12-16

- 修复设备码登录被误判为终局错误：上游在授权完成前回 `200 {"status":"pending"}`，旧实现立刻抛「成功但没有 token」，授权稍慢就永远登不上。现在在设备码有效期内继续轮询。

## 0.2.11 — 2026-12-16

- 按 free-pi-cli 0.6.28 对齐上下文窗口：分模型使用 420K / 262K / 185K / 195K / 200K 的官方窗口，不再统一写死 200K。
- 请求体归一化：`developer` 改 `system`、`max_completion_tokens` 改 `max_tokens`、`reasoning_content` 改 `reasoning`、纯工具调用 assistant 轮补空格；这四类 OpenAI SDK 写法此前会被上游忽略或拒绝，表现为上下文读不懂、工具/文件能力失效、回复混乱。
- 新增回归测试覆盖请求体归一化与分模型窗口；运行时协议其余部分不变。

## 0.2.10 — 2026-12-16

- 修复 4 个流式看门狗测试在 Node 22/24 测试运行器下被取消的问题；运行时协议与行为不变，CI 发布测试可完成。

## 0.2.9 — 2026-12-16

- 精简 README，按 magpie-workbuddy 的风格只保留安装、登录、能力边界、验证与文档入口；协议细节仍留在 `docs/protocol.md`。
- 同步 npm 描述与 registry 摘要；运行时逻辑不变。

## 0.2.8 - 2026-12-12

- 换用 freepi.ai 官网图标（蓝橙 π + 终端提示符），替换原先自绘的紫色 π；package.json magpie.icon 与 src/provider.mjs ICON 同步。

## 0.2.7 - 2026-12-12

- R19 全面自检修复批次。

## 0.2.6 — 2026-12-12

- 修复 4 处 U+FFFD 乱码（src/checkin.mjs、tests/checkin.test.mjs、CHANGELOG.md 两行）；UTF-8 文本完整性恢复，测试 91/91、check 通过。
## 0.2.5 — 2026-12-12

- R17-5：`account_review` 终局原来不看状态码 —— 任何 message 里出现 "contact support" 的响应（含 5xx 抖动）
  都会被写成 429 + `retry-after: 3600`，一次可恢复的抖动等于把账号锁一天。现在只有 403/429 才算账号状态问题，
  其余按原状态透传。
- R17-6：模型级终局不再伪装成限流。`model_requires_credits` / `premium_allowance` / `reward_required`
  → 403 + `X-Magpie-Sign-In: kept`（只搁置该模型；原来 429「正在尝试其他账号」在本机单账号下只会把同一
  请求反复重打）；图片输入不可用（摘图重发仍 403）→ 400 `invalid_request`（请求级：不重试、不搁置模型）。
- R17-4：`stripImageParts` 只摘**图片**片段且只动 user 轮。原来把 audio/video 一起摘掉、连 assistant/tool
  轮的历史也改，等于悄悄改写用户请求。
- 测试：91/91 通过；`scripts/check.mjs` 形状检查通过。
# Changelog

## 0.2.4 — 2026-12-12

- **图片输入 403 不再死循环**：账号 tier 报 `image input is not available` 时，插件先摘掉 messages 里的图片/音频/视频片段按纯文本重发一次；摘图后拿到 200 就给用户真实文字回答，只有摘图后仍失败才按账号级 429 返回。修复 sentinel 实测 80/120 错误全是「同一带图请求被宿主反复重试、插件从不降级」的循环。
- **`403 account_review` 终局映射**：`this account is under review; contact support` 映射为 429 + `retry-after: 3600` + `X-Magpie-Sign-In: kept`，错误文案含「额度不足」让网关按额度耗尽路由（不再当普通 403 反复打），同时保留凭据不误标账号失效。
- 测试 88 → **91**（新增摘图重发成功 / 无可摘片段仍 429 / account_review 终局三例）。

## 0.2.3 — 2026-12-11

- **消除签到并发竞态窗口**：原来"看在途请求"与"登记自己"之间隔着 `await getAuth()`，期间 relay 插入会两者同发，现把复查移入 inFlight 异步体开头、与 `enterRequest()` 之间不留 await（单线程下原子），竞态窗口归零。外层快检保留作 fast-path。
- 测试 87 → **88**（新增 getAuth 期间 relay 才插入仍跳过一例）。
- 说明：`providers.json` 磁盘延迟落盘 / 重装后即刻 provider on 的重载竞态属 magpie 主程序行为，插件不可修；缓解=重载 settle 后重试（已 documented）。

## 0.2.2 — 2026-12-11

- **Premium 积分为 0 时不再显示该行**（恒 0 占位属外观冗余）；>0 才显示。奖励钱包本就 >0 才显示；USD 窗口保留（0 表示今日已用完，有信息量）。
- 追查「今日额度 13,333 vs /me 4,000」：13,333 为主程序每日积分账本旧快照（quotas.json `limit:13333` / credits-daily.json `total:13333`），上游与插件实时均为 4,000；主程序账本总额不随 quota refresh 更新，属主程序口径，非插件 bug（记录于 KNOWN_ISSUES #181 观察项）。
- 测试 86 → **87**（新增 Premium 0 不显示一例）。

## 0.2.1 — 2026-12-11

**0.2.0 部署后全面自检，修复两处回归/缺口（86 测试全绿）。**

- **修复 200+非SSE 重建 Response 复制上游压缩头**：该路径 body 已 `.text()` 解码，却保留 `content-encoding/content-length`（P2-7 同类漏在新路径）。改用 `responseFrom()` 统一删压缩头。
- **修复看门狗续期口径**：原来对任何块（含 `: keepalive` 注释）都续期，挂死会被心跳掩盖；现只认真实 `data:` 行续期（skill C4），keepalive 不续期。
- 426 提示语改用协商后的实际发送版本（`effectiveClientVersion`），不再硬写基线。
- 清理死常量 `NETWORK_RETRIES`（POST 不重试已为默认行为）。
- 测试 84 → **86**（新增 200 非SSE 压缩头清理、keepalive 不续期两例）。

## 0.2.0 — 2026-12-11

**按全面自检报告修复 P1/P2（活体实测验证）。**

- **P1-1 客户端版本动态协商**：新增 `src/state.mjs`（globalThis 共享态）。catalog 拉 `/client-version` 时吸收 `min/latest`；relay/checkin 发头取 `max(本地基线, min)`，上游抬 min 不再全量 426（不冒充比自身行为更新的 latest）。
- **P1-2 静态兜底目录刷新到 live 32 模型**：移除已下架的 `deepseek-v4-flash`；新增 `savant-1.4`(免费)/`glm-5.4`/`qwen4-35b-a3b`/`amazon-ergo-1.0`/`ultra-ultra-fast-credits`；倍率对齐 live（ultrafast x0.5、kimi x15、abliterated-large-v2 x73 等）；free 集合 = particle/deepseek-v4.1-flash/glm-5.3-flash/savant-1.4。
- **P1-3 额度卡片补新钱包**：`/me` 的 `bonus_wallet_credits/bonus_credits`→「奖励钱包」、`premium_credits`→「Premium 积分」、`remaining_usd_today+cap_usd_today`→「今日 USD 额度」（均只给 balance 不参与路由）；尊重 `visible_allowance:false`（今日额度只显示剩余，used 仍参与路由）。
- **P1-4 图片输入 403 映射为账号级 429（retry-after 1）**：不再原样透传 403 导致整账号 90s backoff，也不搁置模型（纯文本仍可用）。实测：发图给 glm-5.3-flash 由 403 变 429 rate_limited。
- **P2-5 200+JSON 错误信封归一（A1 防御）**：stream 请求收到 200 非 SSE 时解 body，错误信封映射为错误 Response，不当流透传；正常 completion 保留 body 回 200。
- **P2-6 POST 不重试**：`NETWORK_RETRIES=0`，连接层错误直接 503 交宿主，避免重发撞单并发 concurrent_session。
- **P2-7 错误透传删 content-encoding/length/transfer-encoding**：body 已解码，保留压缩头会让下游按 gzip 解明文。
- **P2-8 流式空闲看门狗**：逐块透传不缓冲，旁路监测真实 data: 间隔，空闲超 120s 取消上游并让流报错（不等满 600s 总超时）。实测正常流 usage 帧/[DONE] 完整保留。
- **P2-9 签到落盘 + globalThis 闸门**：`signedDate` 写 magpie 配置目录 `freepi-checkin.json`，跨冷启动同日只签一次（实测新实例读盘 skip）。
- **P2-10 签到与对话并发协调**：relay 与 checkin 共用 globalThis inflight 计数，relay 有在途请求时签到本轮跳过（单并发不抢道）。
- 测试 71 → **84**（新增版本协商/200 信封/POST 不重试/图片 403/压缩头清理/看门狗/签到落盘/并发跳过/钱包窗口等 13 例）。

## 0.1.15 — 2026-12-11

- **修复 `scripts/probe-live.mjs` 广告失败路径崩溃**：第 52 行误用未定义变量 `ads.error`（应为 `adResult.error`），广告上报失败时探针会抛 `ReferenceError` 而非正常报告失败。改为 `adResult.error`，`node --check` 通过，71 个单元测试仍全绿。仅探针脚本改动，不影响运行时逻辑。
- 文档事实校正：`AGENTS.md` 测试数 66 → 71；`README.md` 模型目录处的 CLI 版本 0.6.23 → 0.6.28（与 `src/provider.mjs` 的 `CLIENT_VERSION` 一致）。

## 0.1.14 — 2026-12-07

**按用户要求改名：插件名字改为 `FreePi`**

- **显示名** `magpie-FreePI` → `FreePi`（`package.json` 的 `magpie.name`、`registry-entry.json`
  的 `name`、`src/provider.mjs` 的 `PROVIDER_NAME` 三处同步）。
- **配套**：README 标题与安装示例、ERROR-CODES 426 提示语、tests/mount 断言、AGENTS.md
  本地安装路径同步。包名 `@nircikt/magpie-freepi` 与仓库名 `nircikt/magpie-freepi` 不变，
  provider id 保持 `freepi`，账号与模型不变。

## 0.1.13 — 2026-12-07

- 修复签到器首次触发丢失：`provider.models` 钩子常先于 `auth.loader` 调用（`kick()` 无 auth 启动
  定时器后，`kick(getAuth)` 直接 return，首个 tick 因无 auth 被跳过）。现在每次 kick 在「今日未签」
  时都补排一次短延迟试跑（默认 10s，可配），`auth.usage` 钩子也触发 kick。新增 1 个回归测试。

## 0.1.12 — 2026-12-07

- **新增每日自动签到**：free-pi 的连续奖励（`streak`）与回访奖金（`return_bonus`）由上游按
  「每日活跃」自动判定，没有显式签到端点。插件每天自动用免费模型 `particle` 发一条最小请求
  保活签到（实测免费模型不扣积分：4000 → 4000，仅 `request_count_today` +1）：
  - 每 UTC 自然日最多成功签到一次；失败每小时重试（间隔可配）；
  - 复用 relay 头（`x-session-id` / `x-client-version` / `x-ad-context` / `x-turn-id`），
    与正常对话同通道，并发冲突交给下一轮；
  - 定时器 unref，不阻塞宿主退出。
- 额度卡片新增「连续签到」窗口：显示连续天数、下个里程碑奖励积分、回访奖励是否已到账。
- 新增 5 个签到单元测试（同日去重 / 跨天补签 / 请求头 / 失败重试 / 未登录跳过），共 70 个。

## 0.1.11 — 2026-12-07

- **修复登录 bug（实测复现）**：设备码流程里条款同意（consent）提交失败被 `consent.catch(() => {})`
  吞掉后，`/auth/token` 持续返回 `consent_required`，原实现把它误判为「返回成功但没有 token」，
  导致 GitHub 已授权却登录失败。现在：
  - `waitForToken` 识别 `consent_required`，自动补提交条款同意（最多 4 次、退避重试）后继续轮询；
  - 预提交 consent 失败不再阻断登录回调，交给轮询兜底；
  - 「成功但没有 token」报错带上响应码与上游 message，不再是无信息误导。
- 包名改为 `@nircikt/magpie-freepi`（nircikt 维护版），版本 0.1.11。

## 0.1.10 — 2026-12-01

- 额度卡片去掉伪造的 0% 进度条与「广告保活」状态窗口：上限未知时只显示余额钱包，
  额度字段全缺时不画窗口。广告保活仍在后台运行。

## 0.1.9 — 2026-11-22

- 修正 CLI 0.6.23 的最大输出：`MAX_OUTPUT_TOKENS` 是 **32768**，不是 8192（context 仍 200000）。
- 静态兜底目录刷新到 2026-11-22 的 28 个可用模型（新增 Gemini 4 Carbon/Hydrogen/Neon、
  GPT-6.2 Astra、GPT-OSS 20B、Inkling 2 Mini、Ling 3.0/3.1 Flash、Qwen 3.7 Flash、Solar Mini 4）。
- 426 / `upgrade_required` 映射为 `503 upstream_unavailable`，提示更新插件客户端，不再把裸 426
  当成模型级错误；`403 consent_required` → 401，`premium_allowance` / `reward_required` → 429。
- 广告节奏对齐 CLI 的 launch 复用：session start 的 launch banner 被第一条用户消息复用
  （60 分钟内），不再重复取；宿主重试同一 body 也复用 turnId，不重复计 turn。
- 登录不再 await 广告；设备码 consent 与打开 GitHub 页并行，登录返回更快。
- 目录请求加 30 秒失败负缓存 + stale-while-revalidate，`/client-version` 抖动时不再每次
  阻塞 5 秒；`Retry-After` 优先，`/session/reset` 超时从 20s 降到 5s。
- 清理死代码与重复：client 的 `origin` / `clientVersion` / `readJson.ok/headers`、errors 的
  `url/internal`、重复的 `detailOf`、`runSlot` / `fetchCatalog` / 冗余 `register` 导出；
  会话名、错误体解析、登录 callback、turnId 生成各收成一处。
- 测试 66 个。

## 0.1.8 — 2026-11-18

- 修复上游 426 `free_pi_error`：服务端要求 `free-pi-cli >= 0.6.21`，插件原来发 0.6.19。
  现在按官方 npm 最新 **0.6.23** 发 `x-client-version`。
- chat 头补上 0.6.23 的 `x-ad-context: none`（无广告上下文时显式 opt-out）。
- 静态兜底目录刷新到 2026-11-18 的 18 个模型：新增 `hy4-flash`（x0.2）；
  `deepseek-v4-pro` x5.9、`kimi-k3.1-pro` x22 / premium credits、`solar-pro-4` x1.2、
  `mimo-v2.6-flash` x0.8、`qwen3.5-35b-darkbloom` x2.1、`qwen3.6-plus-uncensored` x37、
  `deepseek-v4.1-flash-1017-ultrafast` x1.6 / 600tps。
- 测试 59 个。

## 0.1.7 — 2026-11-12

- 恢复多模态输入：`deepseek-v4.1-flash`（文本/图片）、`glm-5.3-flash`（文本/图片/视频）、
  `kimi-k3.1-pro`（文本/图片/视频）、`mimo-v2.6-flash`（文本/图片/音频/视频）。
  之前照抄 CLI 的 `input=["text"]` 是错的 —— 那是 CLI 自己走 vision 工具的配置；
  Magpie 直接透传图片，按实测/站点详情页标注。上下文/输出/reasoning/工具仍按 CLI。
- `kimi-k3.1-pro` 在 `young` 账号上会 403 `model_requires_credits`；插件把它映射成
  429 `rate_limited`，让 Magpie 自动换一个 `established` 账号（实测 established 可跑）。
- 测试 59 个。

## 0.1.6 — 2026-11-12

- 去掉设备码登录里的条款 prompt（用量卡片上那块「同意并继续/不同意」）。
  条款移到 README「登录与条款」；登录时仍按 CLI 自动 `POST /auth/consent`（4）。
- 测试 57 个。

## 0.1.5 — 2026-11-12

- 修正广告节奏：**150 秒是旧 Python 反代的经验值，不是官方 CLI**。CLI 的真实行为是
  session start / 每个新用户消息取一条 banner + impression，每 5 个用户轮次取一条
  inline，banner 为 Gravity 时跳过 inline。插件改为同样的 turn 驱动，删掉 150s
  定时器和定时退避；tool 续轮沿用同一 turn id，不重复刷广告。
- 测试 58 个（广告测试按 turn 重写）。

## 0.1.4 — 2026-11-12

- 清理未使用代码：`DEVICE_TIMEOUT_MS`、`modelEntries` 导出、`_internal`、client 的
  `request`/`readJson` 暴露、广告的 `forceByToken` / `uid` / `lastSeen`、usage 的
  `clear`、`sleep` / `modelsResponse` / `CATALOG_TTL_MS` 的多余导出，以及
  `modelNotFound` / `concurrencyConflict` 两个从未使用的错误码。
- 全面对齐 CLI 的默认模型：按 `models[0].id`（当前 `particle`）标 default；
  静态兜底也把 `particle` 放第一。
- `/client-version` 请求补上 CLI 的 `x-freepi-cost-exp: 1`。
- 请求头严格对齐 CLI：`/auth/*`、`/me`、`/client-version`、`/ads/impression`
  不再带多余的 `x-client-*`；`/session/reset` 只带 authorization（与
  `/close-other-session` 一致）。
- 测试 60 个。

## 0.1.3 — 2026-11-12

- 去掉 `auth.checkin` 钩子：free-pi 没有每日签到，免费额度靠后台广告保活。
  之前返回 `inactive` 仍会让宿主在用量里画「立即签到」，现在整块入口消失。

## 0.1.2 — 2026-11-12

逆向官方 `free-pi-cli@0.6.19` 的 dist 后，把插件对齐到 CLI 的真实行为：

- **模型目录改为动态**：`provider.models` 调 `GET /client-version`，按官方的
  `free` / `usage_x` / `section` / `note` 生成条目，过滤 `unavailable`；
  10 分钟缓存，失败回 `MODEL_DEFS` 静态兜底（17 个可用模型）。
- **模型能力按 CLI 的 provider 配置统一**：context 200,000 / max output 8,192 /
  纯文本输入 / `reasoning: true` / 工具由 agent 提供 / `cost: 0`。
  不再使用网页的 1M 上下文与图片/视频模态声明（CLI 走自己的 vision 工具）。
- **对话请求头**：带 `x-session-id` + `x-client-version` + `x-turn-id`，与 CLI 的
  `buildProviderConfig` / turn header 扩展一致。
- **广告**：`/ads/next` 带 `x-turn-id`；Gravity 广告先 GET `imp_url`
  （只允许 `https://*.trygravity.ai|com`），再上报 `imp_fired: true`；
  其它来源省略该字段。
- **设备码登录**：先弹出条款同意（consent_version=4），设备码 session 建立后
  调 `POST /auth/consent`，再轮询 `/auth/token`，与 CLI 顺序一致。
- 测试 60 个。

## 0.1.1 — 2026-11-12

模型表扩到 [freepi.ai/models](https://freepi.ai/models) 的完整清单（17 个）：

- **4 个免费无限**：`deepseek-v4.1-flash`（默认）、`deepseek-v4-flash`、`glm-5.3-flash`、`particle`，仍标 `free: true`。
- **13 个按用量计费**：`free: false`，带上站点的 `~Nx usage` 倍率（`rate`），不会进 Free first 优先档。
- 上下文 / 输出 / 输入模态 / 工具 / 推理 / 发布日期按各模型详情页填写；站点没给规格的
  Defense 系列与 Ultrafast 版不编 `limit`，保守标 text-only、不声明工具。
- `particle` 的工具调用 2026-11-12 实测通过，转为 `toolcall: true`。
- 测试 56 个（新增完整模型表的免费/倍率/模态/规格断言）。

## 0.1.0 — 2026-11-12

首个版本：把 `freepi-proxy` 的 Python 反代改写成 magpie 原生插件。

- **登录**：GitHub 设备码登录（`/auth/github/device` + `/auth/token` 轮询）；
  也支持直接粘贴 Bearer token。
- **广告保活**：进程级调度器，每 150 秒对每个账号拉 banner / inline 两条广告并上报曝光；
  失败按 30s / 60s / 120s 退避。
- **对话转发**：`/v1/chat/completions` 流式 / 非流式透传；200 的 `Response` 原样交回。
- **并发处理**：`409 concurrent_session` 自动 `/session/reset` 重试；
  `429 concurrent` 同账号短退避重试，耗尽后回 429 让 magpie 换号。
- **广告要求**：`402/403 ads_required` 同步补刷后重试。
- **额度卡片**：`/me` → 「今日额度」窗口（`used` 参与路由）+「广告保活」aside 文字。
- **模型**：`deepseek-v4.1-flash`（默认）、`deepseek-v4-flash`、`glm-5.3-flash`、`particle`，
  全部 `free: true`；图片与工具调用能力按 2026-11-12 真机实测标注。
- **无 refresh**：上游 token 是 90 天 JWT，没有续期端点；过期后重新登录。
- **测试**：52 个单元测试覆盖登录、广告调度、重试分支、额度窗口与入口装配。
