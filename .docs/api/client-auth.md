# 客户端账号与登录（Client Auth）— 服务端契约

> 2026-12-14 市场/账号双域名容灾、系统代理、验证码交互与冷启动门控修复（方案 A）：
> - **线上市场双域名粘性容灾**：`server_env.rs` 新增 `PROD_MARKET_BACKUP_API`（`https://filter-manage-admin.6ya.kdns.fr`）、`PROD_MARKET_HOSTS`、`market_api_hosts()`、`ordered_market_api_hosts()`、`remember_preferred_market_host()`，并在 `RuntimeEnv` 增量暴露 `marketApiHosts`；`auth.rs` / `account.rs` / `icc.rs` 与前端 `serverEnv.ts`（`fetchMarket`）统一接入主备切换：幂等 `GET` 在传输失败或 Cloudflare 边缘不可达（520..526/530）时切备并记住首选域名；非幂等写请求（含 `send-code`、`register`、`login`、`refresh`、`security/send-code` 等）**仅在建连前失败（`err.is_connect()`）或 CF 源站连接错误（522/523/525/526/530）时顺序切备**，绝不并发双发或对读超时/524/500/502/503/4xx 重试；第三方 OAuth 浏览器跳转与 `link/start` 固定走主域名确保 `redirect_uri` 与注册回调一致；同一线上环境共用 `production` 凭据作用域，切域无感。
> - **系统代理与超时放宽**：`server_env::http_client_builder()` 通过既有 `winreg` 读取环境变量与 Windows 系统代理注册表（始终绕过 `localhost`/`127.0.0.1`/`[::1]`），接入全部客户端 `reqwest` 通道；`auth::client()` 调整为 `connect_timeout=6s`、`timeout=20s` 覆盖 8s 同步 SMTP 发信。
> - **冷启动门控与验证码交互**：`features::client_login_gate_pending()` + `auth::ensure_client_login_enabled().await` 消除冷启动前端按缓存显示入口时点击发码被未落定门控误拒的竞态（仍严格 fail-closed）；修复 `AuthModal.tsx` 与 `MyInfoModal.tsx` 中 `<label>` 包裹验证码发送按钮的问题，空邮箱点击改为提示并聚焦，发码失败同时弹 Toast 与内联报错。
>
> 2026-12-04 上线前加固（源码已完成，待合并部署与打包发布）：
> - 新增未登录态邮箱找回密码：`POST /api/market/auth/email/reset/send-code`（防账号枚举，仅对 ACTIVE 绑定邮箱发信，共享 60s 冷却与小时限流）与 `POST /api/market/auth/email/reset-password`（独立 `email_reset_codes` 表，验证后更新密码、吊销全部历史会话并签发新会话）；客户端新增 `auth_send_password_reset_code`、`auth_reset_email_password` IPC 与登录弹窗「忘记密码？」入口，本地凭据勾选文案统一为「记住密码」。
> - 远程开关门控闭环（端到端）：后台 `client_login` / `cloud_sync` 同时管控客户端 UI、Rust 运行时与 Go `cmd/market` 服务端（复用共享库 `feature_flags` 表，3 秒缓存 + 异常 fail-closed）；关闭后抓包伪造前端或直调 `/api/market/auth/*`（保留 `/logout` 供注销）和 `/api/market/sync*` 均返回 `503 feature_disabled`（OAuth 浏览器回调返回 503 HTML 提示页），开发模式亦严格遵循后台显式下发的 `false`，窗口聚焦自动刷新（10s 节流），市场投稿在登录关闭时自动降级匿名 `contributorId`。
> - OAuth 回调与安全细节：GitHub 与通用 OAuth 回调统一 `Cache-Control: no-store`、`Referrer-Policy: no-referrer` 及友好中文 HTML 错误页；修复 `ipLimiter` 按 key 自身窗口裁剪；`cmd/market` 启动每小时过期认证记录清理任务；修复客户端 OAuth 绑定 401 会话失效同步与 `account.rs` 安全白名单错误细分；管理端用户管理补齐 `linuxdo` / `linuxsb` provider 筛选与展示。
> - 用户已手测真实 QQ/Gmail 验证码送达与真实浏览器 GitHub 登录/绑定流程通过。
>
> 2026-11-29 线上：生产 market 已提升预发验证过的同一镜像 `ee820a0a0dd6`，版本 `oauth-binding-prod-20261129`。个人资料、邮箱/密码安全及 GitHub 显式绑定生效；生产库已备份，现有数据指纹和三条旧分享检查一致，36 项部署后检查通过，临时账号及所有身份/会话/state/票据已清理。线上 API/admin 和全部预发容器未变化。真实 GitHub 授权由用户手测，正式客户端安装包未发布。
>
> 2026-11-29 预发：GitHub 绑定已部署 `oauth-binding-20261129`，43 项检查通过；线上/预发继续复用既有 GitHub 应用和各自 callback，无需新增绑定回调。两环境公网绑定接口未登录均为 401。
>
> 第三方登录扩展为 github/linuxdo/linuxsb，补充“我的信息”中的显式账号绑定。Linux DO 固定使用公开发现文档的 OAuth 端点，Linux SB 要求从其登录后的应用文档配置授权/token/userinfo 地址；两家均需独立应用凭据，当前均未启用，providers 不返回。

第三方绑定使用 `POST /api/market/auth/{provider}/link/start {port,currentPassword?}`，已设密码账号校验当前 Filter Manage 密码；无密码账号要求 15 分钟内原始登录。返回授权 URL，浏览器回调只创建绑定票据；原生客户端携发起会话通过 `POST /api/market/auth/oauth/link/complete {ticket}` 完成绑定。普通 ticket 端点不能兑换绑定票据，其他会话不能代领。票据消费、身份唯一性检查、当前令牌轮换和其他会话吊销处于同一事务；账号 ID、邮箱、密码及投稿不因绑定改变，冲突返回 409，不合并账号。

新增 IPC：`auth_oauth_start({provider})`、`auth_oauth_link_start({provider,currentPassword?})`。旧 `auth_github_start` 保留。`auth://oauth` 新增 `provider` 和 `purpose:login|link`，绑定完成须原生保存成功且结果账号与发起账号一致才发布成功；关闭、取消、切账号或环境会拒绝旧结果。私有会话令牌/第三方凭据不返回 WebView，资料缓存刷新 provider 状态。

> 个人资料与账号安全历史记录（2026-11-25）：此前预发快照 `3d7c9452` 的 58 项联调通过，临时账号和验证码已清理；当前线上状态见本文开头的 2026-11-29 记录。
> GitHub 部署状态（2026-11-24）：线上与预发均已启用，公开 providers 返回 email/github；start 返回 302，redirect_uri 为各自环境的 HTTPS callback，含 state 与 S256 PKCE。本次更新线上 market 运行配置并重建容器，镜像未变化；真实 GitHub 用户授权及 ticket 兑换尚未实测。
> 状态（2026-11-20）：v0.6.3 正式客户端仍为无登录版本；此前登录与会话加固代码已迁回 `codex/login-cloud-sync` 开发分支，并接入云端备份一期。安全令牌与生命周期回归通过，真实邮箱/GitHub 全流程及新版云端服务尚未部署验证。历史预发记录在本文后续章节保留，不能据此判断当前线上镜像。
> 服务端位于 `filter-manage-api/internal/userauth`（实际源码 `server-go/internal/userauth`），客户端使用原生 Windows 凭据、环境隔离及 Rust 管理的授权回调。
> 正式客户端固定线上，开发构建可切预发；真实账号联调需确认目标服务版本。

账号入口由 `client_login` 控制，`cloud_sync` 为其子项；正式版默认关闭，开发构建可显示本地测试入口。云同步不使用公开的投稿代理白名单，而在 Rust 中以捕获的账号/环境/操作代号调用固定同步路由；退出、新登录或切环境后旧同步操作不能提交本机配置或更新新账号状态。详见 [云同步一期](./cloud-sync.md)。

## 设计要点

- **会话与 admin 后台完全分离**。服务端签发的是 Bearer 令牌（不是 cookie）：
  Tauri webview 的 origin（`http://tauri.localhost` / `tauri://localhost`）是跨站源，
  `SameSite=Lax` 的 cookie 永远到不了客户端，CORS 也不允许带凭据。
- 所有请求带 `Authorization: Bearer <token>`；令牌只存
  **Windows 凭据管理器**（Rust `keyring` crate），不进明文配置文件。
- 令牌是服务端 HMAC 体系之外的不透明随机串（32 字节），服务端只存 SHA-256；
  30 天有效，`refresh` 时原地轮换。**旧令牌重放 = 整个会话吊销**（RFC 9700 轮换要求），
  客户端收到 401 后必须回登录页，不要自动重试。
- 服务端是 OAuth 的唯一参与方（client_secret 不落地客户端）；客户端只负责
  打开浏览器 / 渲染二维码 / 轮询。微信、谷歌后续接入时走同一套 ticket 流程，
  客户端代码不变。

## 登录方式

`GET /api/market/auth/providers` →
`{"providers":[{"id":"email"},{"id":"github","startUrl":"/api/market/auth/github/start"}]}`

按 `id` 渲染入口：`email` 是应用内表单；带 `startUrl` 的是重定向流，
客户端在 `startUrl` 后拼 `?port=<本地监听端口>` 让浏览器 302 回来。

### 邮箱注册 / 登录 / 找回密码（已可用）

```
POST /api/market/auth/email/send-code        {email}                          → 202 {ok, expiresIn}（同邮箱 60s 冷却、3 条/时、每 IP 10 条/时）
POST /api/market/auth/email/register         {email, password, displayName?, code} → 201 Session
POST /api/market/auth/email/login            {email, password}                → 200 Session
POST /api/market/auth/email/reset/send-code  {email}                          → 202 {ok, expiresIn}（防枚举，仅对已注册且 ACTIVE 账号发信，共享冷却与限流）
POST /api/market/auth/email/reset-password   {email, code, password}          → 200 Session（重置密码、吊销全部旧会话并签发新会话）
```

密码 ≥ 8 字符（bcrypt-12）；登录错误统一 401（不区分「邮箱不存在」和「密码错误」）。
注册域表白名单默认 `qq.com,gmail.com`（env `AUTH_EMAIL_ALLOWED_DOMAINS`，`*`=不限）。
验证码 6 位数字、10 分钟有效、错 5 次作废；服务端 SMTP 未配置时 send-code 答 503
`not_configured`。发件走 QQ 邮箱 SMTP（465 隐式 TLS），收件方支持任意邮箱（含 Gmail）。

### Session 结构（登录/注册/refresh/ticket 四个路径统一返回）

```json
{"token":"…43 字节 base64url…","expiresAt":"2026-11-27T18:18:59Z",
 "account":{"id":"1","displayName":"…","email":"…","status":"ACTIVE",
            "createdAt":"…","updatedAt":"…"}}
```

### GitHub（服务端已实现，需配置 OAUTH_GITHUB_CLIENT_ID/SECRET 才启用）

```
1. 打开系统浏览器: GET /api/market/auth/github/start?port=<loopback 端口>
   （服务端 302 到 github.com/login/oauth/authorize，含 state+PKCE）
2. 用户在 GitHub 页面授权 → GitHub 回调服务端
   /api/market/auth/github/callback（换 token、验身份、建号/绑号）
3. 服务端 302 → http://127.0.0.1:<port>/callback?ticket=<一次性票据>
4. 客户端 loopback 监听收到 ticket → POST /api/market/auth/ticket 换 Session
```

`start` 前先起本地监听（`127.0.0.1` 随机端口 1024-65535）；ticket 5 分钟有效、
只能用一次。未配置时 `providers` 不会返回 github，`start` 答 503。

### 浏览器授权回执页（2026-11-30）

本地 `/callback` 收到合法 ticket 后返回客户端内置的 `src-tauri/src/auth_callback.html`，不依赖线上静态资源。页面复用品牌图标，按用户要求与 admin/分享面板的 Web 品牌保持一致：浅色主色 `#7c3aed` 配白字，浅紫背景与白卡片复用 admin token；深色主色 `#a78bfa` 配深色字，背景/卡片/正文沿用官网分享页的深色中性色。按钮、确认图标及焦点环同用紫色，卡片圆角、阴影及顶部淡紫色背景参考分享面板；规范见 `DESIGN.md` 的 Browser Authorization Pages。支持窄屏与减少动态效果偏好；采用「授权成功」及「请返回 Filter Manage，继续刚才的操作。」的简洁文案。此标题表示浏览器授权步骤完成，不代表票据兑换、绑定事务或 Windows 凭据保存已经成功，最终状态仍以 `auth://oauth` 为准。

「关闭页面」仅由用户点击后尝试关闭当前标签；浏览器拒绝时提示手动关闭并返回应用，不通过自定义协议唤起应用。脚本尽力从当前历史条目移除 ticket 查询参数，不读取或展示凭据、不进行网络请求。HTML/图标离线内置；HTTP 设置 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`nosniff` 和禁止外部资源/连接/嵌入的 CSP。禁用脚本仍能阅读回执与手动关闭提示。

此变更仅属于客户端原生内置页面，需完整重启开发客户端或重新打包后生效；刷新已经完成的旧一次性回调地址不能预览新版。HTTP/IPC 参数、票据兑换、账号和环境隔离规则保持原契约。

## 个人资料与账号安全（2026-11-24）

「我的信息」不展示生产/预发环境；环境标签仍保留在安全 IPC 中用于账号/环境隔离。资料显示头像首字、昵称、账号 ID 与注册时间；昵称真实保存。邮箱支持绑定、更换和验证，密码支持首次设置和修改，GitHub 行只展示真实身份状态。旧投稿关联、云端备份和应用设置入口保留。

客户端资料缓存（2026-11-27）：公开资料通过版本化 localStorage 按账号/环境长期保存，没有自动删除期限，重启后仅在原生登录会话恢复成功时读取对应快照。打开先显示缓存；距离上次服务端校验不足 24 小时直接复用，超过一天或原生会话带回更新的账号资料时后台刷新，相同登录意图的并发加载共享一次 IPC。昵称、邮箱和密码操作成功后立即更新并持久化已确认字段，修改不延长其他安全字段的校验周期；会话续期和同账号重新登录保留缓存，切账号/环境只读取各自数据。退出、会话失效或 401 删除当前账号/环境的缓存，旧请求不能覆盖新快照。缓存损坏时删除并重新获取，存储不可用时退回内存；网络失败保留已有资料并允许强制重试。只序列化明确的公开资料字段和校验时间，不存令牌、密码、验证码或随登录时间变化的重新认证标志；强认证要求由当前服务端请求裁定。

### 本机头像（2026-11-27）

资料弹窗和顶栏账号按钮共用 `AccountAvatar`。2026-11-28 按用户反馈将 Thumbs 卡通插画替换为 12 张图片，分「二次元」「海滩」「山水风景」三类，每类 4 张；大缩略图、名称和圆形预览使用同一张图和构图位置。素材来自 Wikimedia Commons 许可记录为公有领域、CC0、CC BY 2.0 或 CC BY-SA 4.0 的图片，作者/源页面/许可/显示位置统一记录在 `public/avatars/catalog.json`，随包保留 README 和许可文本；选择器不展示作者/许可说明或相关入口。二次元人物为已公开发布的 Artbreeder 生成作品；本次生成接口不可用，未使用生成结果。

运行时只读取打包的 JPG，不请求外部头像服务；未手动设置时按账号/环境稳定选择海滩或风景默认图。旧版 Thumbs ID 失效后回退默认风景，已有自定义图片不受影响。来源、署名及许可保留在随包文件中，选择器没有外链。图片保持下载原件或 Wikimedia 标准缩略版本，只以 CSS 进行界面裁切；带署名和相同方式共享要求的图片保留原许可。顶栏头像使用 1px 细边框和 2px 内留白，悬停边框提亮，菜单展开时增加轻量高亮环，按钮仍为 32×32。

用户可选内置头像、选择本地 JPG/PNG/WebP、恢复默认；选择器先预览，保存后才生效，取消不改头像。自定义图片在前端检查文件签名、5 MB 上限及像素范围，居中裁切、重编码为 256×256 WebP（平台不支持时允许浏览器 PNG 回退），不保留原始文件路径、文件名或 EXIF。自定义 SVG、远程 URL 和无效图片不接受。存储失败显示错误，不伪报保存成功；关闭或切账号后不应用尚未完成的图片处理结果。

头像偏好独立存于 `filter-manage:local-avatar:v1:<apiEnv>:<accountId>` 的 localStorage，跨重启保留，同账号在其他设备需分别设置。完整本机偏好不进入 `AuthAccount`/`AuthProfile`、原生 IPC、HTTP 请求、云备份快照或 ICC 上传流程；本机头像更改无需登录接口或服务端变更。退出后本机偏好保留，下次同账号登录时恢复。产品文案明确标注「仅在这台设备生效，不会上传或云端同步」。

2026-11-28 分享方案另设「分享头像」：只允许内置图编号，可默认沿用本机的内置选择；本机为自定义图片时回退内置风景图。创建分享仅携带独立 `avatarId`，自定义图片、data URL 和本机路径均不发送。公开资源提前发布到 R2 `avatars/v1/`，官网和预发分享页通过固定白名单读取，客户端接收预览使用内置素材。此功能不增加账号头像同步或自定义上传，详见 [分享接口](./share.md#内置分享头像2026-11-28)。

### market HTTP

| 方法/路径 | JSON 参数 | 返回 |
|---|---|---|
| GET `/api/market/auth/profile` | 无 | `{account,providers:string[],emailVerified,hasPassword,reauthenticationRequired}` |
| PATCH `/api/market/auth/profile` | `{displayName}` | `{account}` |
| POST `/api/market/auth/security/send-code` | `{purpose:"email_bind"\|"password_set",email?}` | 202 `{ok:true,expiresIn}` |
| POST `/api/market/auth/email/bind` | `{email,code,currentPassword?}` | 私有 Session，原账号不变 |
| POST `/api/market/auth/password` | `{password,currentPassword?,code?}` | 私有 Session，原账号不变 |

均要求 Bearer，会话校验先于输入解析，不接收客户端 accountId。密码账号的邮箱操作要求当前密码；GitHub 无密码账号要求原始登录在 15 分钟以内，refresh 不延长强认证时间。首次设密码需已验证绑定邮箱及 `password_set` 验证码；改密码可使用当前密码或绑定邮箱验证码。密码至少 8 个 Unicode 字符、最多 72 个 UTF-8 字节；重复确认仅前端校验。旧邮箱验证状态不猜测，新邮箱注册/绑定时记录验证时间。

安全变更在一个事务内更新账号/邮箱身份、消费正确验证码、吊销其他会话并轮换当前会话，任一步骤失败整体回滚。错误验证码计数提交后返回 400；最多 5 次错误、10 分钟有效、单次消费，账号/用途/邮箱隔离且不能与注册验证码混用。收件邮箱发送冷却在不同用途之间共享 60 秒。冲突不自动合并账号。账号锁先于会话锁，邮箱登录也锁定账号后验证密码，阻止旧密码产生并发新会话。

### 原生公开 IPC

| 命令 | 参数 | 返回 |
|---|---|---|
| `auth_get_profile` | 无 | HTTP Profile 加 `apiEnv`，不含凭据 |
| `auth_update_profile` | `{displayName,operationId}` | PublicSession，保留私有 token/expiry，只更新账号快照 |
| `auth_send_account_code` | `{purpose,email?,operationId}` | `{ok,expiresIn}` |
| `auth_bind_email` | `{email,code,currentPassword?,operationId}` | PublicSession，原生持久化新私有会话后发布事件 |
| `auth_set_password` | `{password,currentPassword?,code?,operationId}` | PublicSession，原生持久化新私有会话后发布事件 |
| `auth_cancel_account_operation` | `{operationId}` | void，只取消对应账号操作 |

账号操作使用独立 account generation/operation ID，并同时校验既有登录意图、环境、账号和发起时 token；AUTH_LOCK 串行化认证网络操作。关闭、退出、账号/环境/意图变化后旧响应不能持久化或更新新 UI。安全响应的账号必须匹配发起者，必须包含轮换的新令牌；未能保存的新令牌尽力远端吊销。HTTP JSON 不跟随重定向，账号响应累计大小不超过 64KiB；公开 IPC 只返回明确的安全字段，不转发原始 JSON/token。

401 清对应环境会话，400 错误密码/验证码和 403 重新认证要求不清会话。前端通过共享 authLifecycle 更新会话和顶栏显示，关闭/切表单清敏感输入，重发冷却、防双击、加载/失败/成功反馈均由真实结果驱动。重新登录成功后打开对应账号资料页，不能将新账号结果用于旧账号表单。旧服务未支持新接口时明确提示，不显示保存成功。

详见 [三端交接](../handoff/account-settings-frontend.md)。本次不增加退出后的公开找回密码、账号合并、GitHub 解绑或头像上传；新接口已部署预发及线上市场服务，正式客户端仍需单独打包发布。

### 预发部署与联调（2026-11-25）

- 服务端快照来自 `codex/account-settings-staging` 的 `3d7c9452b0106ee97ce575b85976d8ae3bd95e05`，仅发布账号功能，不包含本地尚未上线的云同步改动。预发 market 镜像为 `sha256:2ffa0b4b2daab97b6640f8396812495c11b83089d0833ace868665c839d2caa3`，GHCR manifest 为 `sha256:2d40fba8628a51868cb46c5068afee3d4cd15087cf7dc66ce59a114d2caf93da`。
- CI run `45428435683` 已推送 staging 与 SHA 镜像；随后 GitHub Actions 构建缓存导出返回 504，导致任务报失败、SSH rollout 被跳过。`watchtower-staging` 于 2026-11-24 23:49 完成 API/market 两容器更新，记录 `Updated=2, Failed=0`；以运行镜像与真实接口验证为部署证据，不声称 CI 全绿。
- 58 项检查覆盖未登录五个新路由的 401、注册后邮箱验证/密码状态、Unicode 昵称保存、错误密码及验证码不改变账号、邮箱更换与密码修改、旧令牌拒绝、其他会话吊销、邮箱冲突 409，以及无密码 OAuth 夹具绑定邮箱后首次设密码并保留账号 ID/GitHub 身份。原始登录的 15 分钟安全窗口在 refresh 后仍保持。
- 联调仅使用独立预发数据库和临时账号；验证码以受控数据库夹具注入，没有发送真实邮件，也没有完成真实 GitHub 用户授权。临时账号及级联身份/会话/安全码、注册验证码均已清理，未重置账号序列。线上 API/market 容器 ID、镜像与启动时间在验证前后保持一致，未写线上数据库。
- 使用最新开发客户端时，在「设置 → 开发设置」选择预发；新增 Rust IPC 需要完整重启 `tauri dev`，仅刷新前端不能更新原生命令。正式客户端固定线上，本次未发布新安装包。

## 会话维护

```
GET  /api/market/auth/session  (Bearer)  → {"account":…}   启动时校验
POST /api/market/auth/refresh  (Bearer)  → Session          临期前轮换
POST /api/market/auth/logout   (Bearer)  → {"status":"ok"}  幂等
```

## 匿名投稿身份绑定

客户端现在的投稿身份是本地 UUID（`contributor_id`）。首次登录成功后调：

```
POST /api/market/auth/bind-contributor  (Bearer)
     {contributorId:"<本地 UUID>", nickname:"…"}   → {"status":"ok"}
```

绑定后 `GET /api/market/submissions`（不带 contributorId 参数，带 Bearer）
返回该账号名下全部投稿（含登录前的）。 contributor 已绑定其他账号时返回
409 `conflict`——此时不要重试，提示用户当前身份归属另一个账号。

## 错误形状

| HTTP | error | 场景 |
|---|---|---|
| 400 | validation_failed | 邮箱/密码/port 格式问题（message 中文，可直接展示） |
| 401 | unauthorized | 凭据错误 / 会话失效 / 票据无效 / 账号禁用 |
| 409 | conflict | 邮箱已注册；contributor 已绑定其他账号 |
| 429 | rate_limited | 注册 5/时/IP，登录 10/时/IP，票换取 30/时/IP |
| 503 | not_configured | 请求了未启用的 OAuth provider |
| 502 | email_delivery_failed | SMTP 投递失败或超时；message 可直接展示，内部 SMTP 信息不返回客户端 |

## CORS（服务端已修）

`/api/market/*` 预检允许 `POST,PUT,PATCH,DELETE` + `Content-Type, Authorization`，
`Allow-Origin: *`（Bearer 模式无 ambient 凭据，通配符安全）。
修复前 `Allow-Methods` 只有 GET/HEAD/OPTIONS——**客户端的投稿 POST 此前过不了预检**。

## 服务端可靠性与并发契约（2026-11-10，已部署预发）

- 注册的正确验证码消费与账号/身份/会话创建使用同一事务，数据库步骤或提交失败整体回滚；错误验证码尝试次数提交后返回业务拒绝，5 次上限保持有效。
- GitHub 账号/身份/ticket 创建使用事务；首次授权的身份唯一约束冲突只重试数据库事务一次，不重试 OAuth code/state 交换。
- refresh 锁定会话行，先校验期限、吊销状态及账号 ACTIVE，再原子提交轮换和全部旧令牌哈希历史。账号查询/提交失败返回 500 并保留原令牌；禁用账号返回 401 并吊销会话。
- 任意已记录的旧令牌在 refresh 重放都会吊销当前会话，提交吊销后返回 401。历史表自动创建并回填迁移时仍存在的 prev_hash，无法恢复更早已丢失的哈希；预发与线上独立迁移。
- 同令牌并发 refresh 最多一次成功，其余 401，并按严格重放规则吊销会话。客户端必须串行化/合并 refresh，401 不自动重试。普通鉴权请求使用旧令牌仅返回 401。
- 已提交轮换但网络响应丢失仍可能需要重新登录，数据库事务不能消除该窗口。
- 投稿绑定为原子条件更新；另一账号绑定同 UUID 时返回 409，既有归属和昵称不变；同账号重绑幂等。
- SMTP 连接/TLS/对话共用 8 秒预算并支持请求取消；上游失败返回 502 email_delivery_failed。GitHub 授权完成的上游请求共用 15 秒预算。

以上服务端加固已在预发的 a22ee40 镜像生效；线上仍是旧镜像。下节客户端修复已独立完成，需运行最新客户端代码联调。

## 客户端 Rust IPC（2026-11-09）

客户端 PublicSession 为 `{apiEnv, expiresAt, account}`，**不返回 token**；完整私有会话只保存 Windows 凭据管理器，production/staging 使用不同条目。旧明文缓存清理、不迁移。`auth_get_session` 离线仅返回当前环境未过期 ACTIVE 的安全快照，线上校验后保留原 expiresAt。JSON 端点不自动跟随重定向。

| 命令 | 参数 | 返回与说明 |
|------|------|------------|
| `auth_email_login` | `{email,password?,operationId?,rememberPassword?,useSavedPassword?}` | PublicSession；新 UI 提交应传独立 operationId |
| `auth_email_register` | `{email,password,displayName,code,operationId?,rememberPassword?}` | PublicSession |
| `auth_send_password_reset_code` | `{email}` | `{ok,expiresIn}`；发送找回密码验证码 |
| `auth_reset_email_password` | `{email,code,password,operationId?,rememberPassword?}` | PublicSession；重置密码、吊销全部旧会话并自动登录 |
| `auth_cancel_email` | `{operationId}` | 取消指定当前邮箱请求意图；不取消另一个新操作，不清理已登录凭据 |
| `auth_get_session` | 无 | PublicSession 或 null；不重复轮换 |
| `auth_refresh` | 无 | PublicSession；网络 mutation 串行，前端须合并重复刷新 |
| `auth_logout` | 无 | 先清当前环境凭据，再尽力远端吊销；禁止旧响应恢复会话 |
| `auth_github_start` | 无 | `{attemptId,url}`；Rust 负责监听、ticket 兑换、持久化 |
| `auth_cancel_oauth` | `{attemptId}` | 取消指定尝试，忽略其他新尝试 |
| `auth_market_request` | `{method,path,body?,authenticated?}` | 白名单投稿 JSON 代理；Bearer 只存在 Rust |

`auth://session` 返回 `{apiEnv,session}`；认证 401 清对应环境会话后发 null。`auth://oauth` 返回 `{attemptId,apiEnv,status,session?,message?}`，status 为 success/error/timeout/cancelled。前端应先订阅、过滤环境/尝试 ID，并在用户新操作 pending 时忽略旧非空 native 快照。

投稿代理只允许 GET `/api/market/submissions[?contributorId=<UUID>]` 与 POST `/api/market/submissions`、`/api/market/submissions/token`。省略 authenticated 时自动使用有效安全会话，从未登录时匿名；已有过期/无效会话返回 unauthorized 而不降级。true 必須认证，false 明确匿名。认证 GET 去掉本地 UUID 查询；认证 POST 使用安全会话独立账号 UUID，先绑定归属，再覆盖 body.contributorId。旧匿名身份可用 auth_bind_contributor 显式迁移，409 不影响新的账号 UUID 投稿。

邮箱请求关闭时调用 auth_cancel_email；旧邮箱/刷新/启动恢复/OAuth 响应不能在新登录、退出或 OAuth 意图后持久化。loopback 只接受 GET /callback + 单个合法 ticket，header 4096 字节上限、累计 500ms 与取消检查、OAuth 总时限 5 分钟。旧 auth_exchange_ticket 与 auth://ticket IPC 已移除。错误前缀为 unauthorized:/conflict:/cancelled:，不重试 401 或自动降级匿名。

完整前端接入与测试说明见 [交接文档](../handoff/client-auth-hardening-frontend.md)。

开发环境实际切换会使 native 登录意图失效并取消旧 OAuth，但保留两边安全凭据；即使环境来回切换，旧邮箱/恢复/刷新响应也不能重新保存。正式版 RuntimeEnv.apiEnv 标签与实际 production endpoint 一致。

## 客户端接入与验证（2026-11-09）

已完成原生 Windows keyring、安全私有会话、旧明文缓存清理、production/staging 环境隔离、共享启动恢复与 refresh、请求意图/取消/旧响应保护、401 会话 UI 同步、Rust 投稿代理与账号投稿 UUID。保留原 AccountMenu/MyInfoModal；旧匿名投稿迁移 409 明确提示，网络失败可在资料弹窗重试。分享仍为匿名能力，登录文案不承诺分享归属迁移。

React 在监听 auth://session 之后执行一次共享恢复；StrictMode 重挂载不会重复轮换。新登录、退出与环境切换阻止旧 IPC/事件覆盖；后台 cancelled 结果静默处理。发送验证码期间防双击，按环境+邮箱记录 60 秒重发时间，等待环境就绪期间关闭弹窗不再发出旧请求。

本机验证：`cargo check --all-targets` 无警告；`cargo test --lib -- --test-threads=1` 共 100 项通过（含 21 项 auth 和 4 项环境测试）；23 项 Node 状态/IPC 桥接回归、TypeScript 与生产构建通过。Windows 原生凭据另经两个独立进程验证写入/读回并清理。测试使用随机凭据服务和本机模拟 HTTP，不读取真实 token、不发送真实验证码。

真实账号的邮箱注册/登录与线上 GitHub 授权未在本轮运行；旧安装包不会因源码修复自动更新。首次运行新版本会清除无法确认环境的旧登录记录，需要重新登录；尚未打包发布。

**更新于：2026-11-09 — 客户端登录生命周期与投稿身份修复，前后端契约已同步。**

## 注册用户自增 ID（2026-11-11，已部署预发）

- 注册账号表 `user_accounts.id` 改为 PostgreSQL `bigint GENERATED ALWAYS AS IDENTITY`，从 1 开始递增；身份、会话和登录票据的 `account_id` 外键同步改为 bigint。会话 ID、匿名/账号投稿身份 UUID 和后台管理员账号保持各自原有含义。
- 登录、注册、refresh、ticket、session 及后台用户列表中的 `account.id` / `id` 仍是十进制字符串，例如 `"1"`、`"2"`。前端和客户端不能转成 JavaScript number，以免丢失 bigint 精度；现有客户端字符串协议可兼容。
- market 启动时 `userauth.Repo.EnsureSchema` 在一个事务内识别旧 text 主键并执行一次性测试阶段迁移：删除旧注册账号，通过级联删除其登录身份、会话、轮换历史及账号票据，解除旧账号的 `market_contributors.account_id` 绑定，再转换主键及外键。保留投稿、ICC 数据、投稿 UUID 和后台管理员。
- 首次升级后旧测试账号需要重新注册，新账号从 `"1"` 开始。已经是 bigint 的数据库后续启动不再清理或重置序列；并发启动通过事务级 advisory lock 串行化，迁移失败会完整回滚。
- 预发和线上是独立数据库。2026-11-11 已按用户授权部署预发 `b6b2e2e`（CI run 43024858715），清理预发 2 个旧测试账号及登录记录；数据库主键与相关外键均为 bigint，序列尚未调用，下一次注册从 ID 1 开始。ICC、投稿、contributor 和后台管理员保留。线上数据库与服务镜像未变化。
- 用户列表按注册时间倒序、数字 ID 倒序分页；ID 搜索使用十进制文本的字面量子串，不改变昵称、邮箱搜索及权限。

## 方案广场认证代理命令（2026-12-06）

- 新增 `plan_market_request({ method, path, body?, authMode? }) -> Result<Value, String>`（`src-tauri/src/auth.rs`）：与旧 `auth_market_request` 完全解耦（不触发 `bind_identity`，不注入 `contributorId`），仅放行 `/api/market/plans*` 路径白名单与 `GET`/`POST`/`PATCH`/`DELETE`，并在 Rust 侧同步执行 `plan_market` / `plan_market_publish` 原生门控。
- `authMode` 支持 `"none"`、`"optional"`（默认；有有效会话时附加 Bearer 获取 `likedByMe`/`favoritedByMe`，`GET` 返回 401 时自动降级匿名重试一次不阻断公开浏览）、`"required"`（强制登录，401 清理当前环境凭据并发 `auth://session` 失效事件）。
- 结构化错误前缀：`content_rejected:<field>:<msg>`、`feature_disabled:<msg>`、`rate_limited:<msg>`、`duplicate:<msg>`、`forbidden:<msg>`、`not_found:<msg>`、`validation_failed:<msg>`、`unauthorized:<msg>`。完整契约见 [plan-market.md](./plan-market.md)。
- 管理员封禁用户（`POST /api/internal/icc/users/{id}/ban`）现联动将该账号在架的方案广场条目全部置为 `REMOVED_BY_ADMIN`（原因「账号已封禁」），响应新增 `removedPlans` 计数。
