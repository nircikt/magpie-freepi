# free-pi 协议事实

来源：2026-11-12 起对 api.freepi.ai 与 free-pi-cli 0.6.45 的实测与逆向。

## 通道形状

- 上游是 OpenAI 兼容的反代。免费额度靠两个额外动作维持：
  看广告并上报曝光；同一账号同时只允许一个请求，卡住时 `POST /session/reset`。
- 插件把这两件事都放在进程内完成，不再需要 freepi-proxy 的 Python 进程。
- 上游没有 `/v1/models`（实测 404），模型表必须静态写死，或从
  `GET /client-version` 动态拉。

## 登录方式

- **GitHub 设备码**：`POST /auth/github/device` 建会话 → `POST /auth/consent` →
  轮询 `POST /auth/token`，拿到 90 天 JWT（无 refresh）。
- **浏览器登录态**：本地 Chrome / Edge / Brave / Chromium profile 的 Local Storage 里
  存的 FreePi `auth_token` 可直接用 `/me` 验活。free-pi 网页端存的是 Clerk 会话
  （`__clerk_protect_st:clerk.freepi.ai`），上游 API 不认，遇到时必须回退设备码流程。

## 端点与请求头

```
POST /auth/github/device   → { session_id, user_code, verification_uri, ... }
POST /auth/token           → { token } / { code: "authorization_pending" }
GET  /me                   → 额度、tier、handle
GET  /client-version       → 官方 CLI 的模型目录
POST /auth/consent         → { session_id, consent_version }
GET  /ads/next?slot=…      → 一条广告
POST /ads/impression       → 上报曝光（保活的关键一步）
POST /session/reset        → 释放卡住的并发会话
POST /v1/chat/completions  → OpenAI 兼容对话（流式/非流式）
```

- 请求头按 free-pi-cli 0.6.45：`/ads/next` 带 `x-client-version` / `x-client-os` /
  `x-client-arch` / `x-client-timezone` / `x-client-locale`；chat 的 provider 头
  由 relay 统一加：`x-session-id` / `x-client-version` / `x-ad-context: none` /
  `x-turn-id`；`/me`、`/auth`、`/session/reset` 只带必要的 authorization。
  所有请求统一带 `user-agent: magpie-freepi/<版本>`（`src/client.mjs`）。
- 客户端版本：插件基线 `0.6.45`，发头取 `max(基线, /client-version 的 min)`，
  上游抬 min 时自动向上协商、不冒充 latest。

## 官方 DSH 客户端身份（0.2.15+）

- 上游开始限制非官方客户端直连。插件复刻官方 `dsh-free-pi-official` 的「安装密钥 + 广告条在线心跳」：
  复用 `$DSH_HOME/freepi-install.json`（默认 `~/.dsh`）的 `fpi_...` 安装密钥，
  用 GitHub JWT 调 `POST /dsh/frame/claim`（body `{ install_id }`）与
  `POST /dsh/frame/beat`（`visible` / `doc_visible` / `v2` / `ratio` / `width` / `height` /
  `scale` / `input` / `webdriver: false`），拿到 200 后 chat 以
  `x-freepi-client: dsh` + `x-freepi-client-version: 0.1.0-beta.3` +
  `authorization: Bearer fpi_...` 发送。
- 跨冷启动共享：claim/beat 状态与心跳定时器按 token 放进 globalThis 注册表
  （`__freepiDshRegistryV1`），每个账号只 claim 一次 + 一条心跳；`ensure()` 60s 就绪缓存、
  30s 失败负缓存、inflight 合并，claim/beat 各 8s 超时。心跳间隔取 `beat_interval_ms`（下限 1s）。
- 任一步失败静默回退原有 JWT 路径；`FREEPI_API_KEY` / paste-key 模式不走此路径。
  DSH 身份下 chat 401 先回退 JWT 重发一次，仍 401 才报 `session_expired`（避免把有效账号标死）。
- `freepi-install.json` 内容损坏时用临时文件 + rename 原子覆盖重新生成，不会永久回退。
- 安装密钥与 `install_id = sha256(secret)[:32]` 与官方插件共用同一个文件，避免两份身份。

## 登录

- 只有一种凭据：Bearer token（JWT，90 天）。没有 refresh_token、没有续期端点。
- token 过期后 `/me` 或对话返回 401，magpie 会标记账号并提示重新登录。
- 设备码流程：`POST /auth/github/device` 发起，callback 轮询 `/auth/token`。
  上游的 pending 不是错误：`authorization_pending` / `slow_down` 继续等；
  `expired_token` / `access_denied` / `invalid_grant` 立即失败。
- CLI 的顺序是先提交 consent 再轮询。consent 与用户打开 GitHub 并行，
  不阻塞把授权 URL 交给 magpie。`consent_version=4`。
- 轮询时其它非 200（含上游偶发 5xx）继续等，直到设备码过期。
- `consent_required`（401）表示 consent 没有记录；重新登录会重新提交。

## 签到与连续奖励

- 上游没有显式签到端点。`/me` 与 `/me/stats` 返回 `streak`（`days` / `next_milestone_day` /
  `next_reward_credits` / `eligible` / `message`）和 `return_bonus`（`show_card` /
  `credits_back` / `day2_granted` / `day7_granted`），发放由服务端按「每日活跃」自动判定；
  CLI 只展示，不领取。
- 实测：免费模型（`particle` 等 Free Unlimited）请求不扣积分（`remaining_credits_today`
  不变，仅 `request_count_today` +1）。
- 插件实现：`src/checkin.mjs` 每天（UTC，与 `refill_at` 对齐）用目录首个 `free: true`
  模型（目录不可用回退 `particle`）发一条 `max_tokens: 1` 的最小请求保活签到；
  同一账号同一天成功一次即止，失败每小时重试；按 uid 落盘去重，多账号互不覆盖；
  请求头与 relay 相同（`x-session-id` / `x-client-version` / `x-ad-context: none` / `x-turn-id`）。
- consent 与设备码登录：见「登录」一节。

## 广告保活

free-pi-cli 0.6.45 的真实行为（pi-ads）：

- session start → 取一条 launch banner 并上报 impression。
- 启动后的第一条用户消息复用 launch banner（60 分钟内、同一 token），不重复取。
- 之后每个新用户消息 → 取一条 banner 并上报 impression。
- 每 5 个 turn（默认 `AD_INLINE_TURN_FREQUENCY=5`）→ 取一条 inline 广告。
- banner 是 Gravity 时跳过 inline（同一轮只展示一个第三方广告）。
- 没有「每 150 秒」的定时器。150 秒是旧 Python 反代的经验值。
- Gravity 广告先 GET 一次 `imp_url`，再上报 impression 并把 `imp_fired` 设为 true；
  其它来源不碰 `imp_url`，`imp_fired` 省略。失败不影响保活。
- 只取 next 不上报 impression 不算看完；impression 是保活完成的判据。
- 每个 turn 的 `x-turn-id` 是 UUID；没有 `crypto` 时退化为 `turn-<时间戳>`。

插件没有终端 UI，所以 turn 按 magpie 的一次用户请求计：relay 看到请求体最后
一条消息是 user 时调用 `noteUserTurn`，tool 续轮不重复刷广告。宿主重试同一 body
时用 60 秒指纹去重，不重复计 turn。

## 模型目录

`GET /client-version` 返回：

```
{ min, latest, model, models: [{ id, name, display_name, free, usage_x,
  section?, note?, unavailable?, stats_id? }], fusion, experiments }
```

- 这是 free-pi-cli 0.6.45 真正用的目录，不是 freepi.ai/models 的网页表。
- CLI 的默认是 `models[0]`（第一条非 defense）；目录顺序变了也跟着变。
- `unavailable: true` 的模型不列，免得用户选中必报错。
- 目录一天变不了几次。缓存 10 分钟；失败后 30 秒内直接回兜底。
- 静态兜底 `MODEL_DEFS` 与 2026-12-11 的可用模型一致（33 个）。
  `free=true` 只给目录里 `free: true` 的模型；`rate` 是官方 `usage_x`。
- 上下文按 CLI 分模型窗口（420K / 262K / 185K / 195K / 200K，未知 id 才回退 262,144）：
  `contextWindowFor` 优先取官方 id 对应窗口，不再用 `Math.max` 把 131K/185K/195K/200K 抬回 262K。
  输出 32,768、reasoning=true。
  工具由 agent 统一提供，cost 全 0（真正的成本是 credits）。
- input 模态不照抄 CLI 的 `["text"]`：CLI 的 agent 走单独的 vision 工具，
  把模型请求固定成 text；magpie 直接透传图片，所以按实测/站点详情页标：
  `deepseek-v4.1-flash` / `glm-5.3-flash` / `kimi-k3.1-pro` / `mimo-v2.6-flash`
  支持图片。动态目录若带输入模态字段（`input_modalities` / `modalities.input` /
  `capabilities.input`）则按目录补齐，缺失时沿用上述已验证表。
- `display_name` 可能带 `· Free Unlimited: limited time`、`· ~Nx usage`、
  `· unavailable` 等后缀。插件清掉后缀，再把 `section` / `note` 拼回名字。
- 目录缓存过期后先返回旧表，后台刷新；刷新失败仍用旧表。

## 对话转发与重试

- 200+SSE 逐块透传（旁路空闲看门狗，不缓冲不改写），空闲超 120s 中断；200+非 SSE 解 body 归一业务码（A1）。
- 流式超时：`CHAT_TIMEOUT_MS`（600s）只覆盖到「等到响应头」，拿到响应后清掉计时器；响应体交给 120s 空闲看门狗，活跃长流不会被总时长硬切。非流式仍覆盖到响应体读完。
- Inference API key 流式路径：`inferenceChat` 返回原始 `Response`，`watchStream` 直接透传，不在 client 里缓冲。
- POST /chat/completions 连接层错误不重试，直接 503 交宿主。
- 403 `image input is not available` → 摘掉图片片段重发一次；仍失败按请求级 400 `invalid_request`，不整账号 backoff、不搁置模型。
- 透传上游错误时删 content-encoding/content-length（body 已解码）。
- 409 `concurrent_session` → `/session/reset` 后重试。
- 429 `concurrent` → 短退避重试。`retry-after` 超过 2 秒就直接回 429，
  让宿主换号；插件不在进程内睡很久。
- 402/403 `ads_required` → 同步补看广告后重试，只补一次。
- 401 → 回 `session_expired`，让 magpie 标记这个账号。
- 403 且 code 是 `model_requires_credits` / `premium_allowance` / `reward_required`
  → 403 + `X-Magpie-Sign-In: kept`（模型级终局，只搁置该模型，不误当限流）。
- 403/429 且 `code === "account_review"` 或明确 `account is under review` →
  429 + `retry-after: 3600` + `kept`；普通 429 文案里的 `contact support` 不触发一天冷却。
- 402 且不是 `ads_required` → 免费额度用尽，映射成 429。
- 426 / `upgrade_required` → 503，提示更新插件版本。
- 其它错误按上游原文透传，保留厂商 message 与状态码。
- 重试都在同一个账号内完成。换账号是 magpie 的事。
- 不支持的端点回 501，不能用 404（会被当成模型不存在而搁置模型）。

## 额度卡片（宿主契约）

- 有 `used` 的窗口参与路由排序；只有 `balance` 的窗口不参与路由。
- 没有额度字段时返回空 `windows`，不发占位窗口。
- `resetsAt` 必须是 ISO 字符串或数字。`refill_at` 已经是 ISO；解析失败就整条不写。
- `/me` 字段：`allowance_credits` / `remaining_credits_today` / `refill_at` / `handle` /
  `tier`；新增 `bonus_wallet_credits`/`bonus_credits`（奖励钱包）、`premium_credits`、
  `remaining_usd_today`+`cap_usd_today`（USD 钱包）、`visible_allowance`。额度缓存 60 秒，同 token 并发合并。
- 新钱包窗口只给 `balance` 不参与路由排序；`visible_allowance:false` 时今日额度只显示剩余（used 仍参与路由）。
- 客户端版本协商：`/client-version` 的 `min/latest` 记入 globalThis；发头取 `max(基线, min)`。
- 签到 `signedDate` 按 uid 落盘 magpie 配置目录 `freepi-checkin.json`（旧版无 `accounts` 字段才回退顶层日期）；relay 与 checkin 共用 inflight 闸门。
- 广告账号态、额度缓存（成功 60s / 失败 5s）、目录缓存（成功 10min / 失败 30s）、签到器、DSH 心跳注册表均经 `state.mjs` 的 `sharedMap` / globalThis 共享，宿主冷启动重建实例不丢、也不会重复起定时器。
- 浏览器登录态解析一次扫描 LevelDB（`scanBrowserStorage`），API key / CLI JWT / Clerk 信号复用同一份结果；mtime 截止 90 天（匹配 JWT 有效期）。
- 请求体归一化在 `relay.mjs` 入口一次完成，始终序列化发送归一化后的 body（包括无 `freepi/` 前缀的常规调用）。
- `/me` 的 `user_id` 是 UUID；`handle` 是显示名。

## 宿主契约（插件侧）

- `config`：用户已在 plugins.json 配了 provider 段就不覆盖它。未登录时也要给
  `models`，否则界面显示 0 models。
- 粘贴 token 分支用空 `url` + `opened: true`，阻止宿主打开 `about:blank`。
- `loader` 的 `apiKey` 留空；`authorization` 由插件 `fetch` 自己加。
- oauth 登录结果必须有 `refresh` 字段，值可以是空串；宿主靠它判断 oauth 账号。
- `getAuth()` 可能返回 oauth（`access`）或 api（`key`），两种都读。
- config 的静态表读 `tool_call`，`provider.models` 读 `toolcall`；两个字段都写。
- `ICON` 必须与 package.json 的 `magpie.icon` 一致。
- OpenAI SDK 传 body 可能是 string / Uint8Array / ArrayBuffer / ReadableStream / Request。

## 错误语义

- 每个出口都带 status + code + 有信息量的 message；`error.type` 按状态码分类（401 `authentication_error`、429 `rate_limit_error`、400/403/404/409/499/501 `invalid_request_error`、其余 `upstream_error`）。
- 上游 code 可能在顶层 `code`，也可能在 `error.code`。
- 登录失效才用 401；模型级错误用 404，不拿 401 顶。
- 超时 / 连不上落 503 / 504（可重试），不落 502（宿主不换号）。
- 词表与出口见 ERROR-CODES.md。
