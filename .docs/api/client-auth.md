# 客户端账号与登录（Client Auth）— 服务端契约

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

### 邮箱注册 / 登录（已可用）

```
POST /api/market/auth/email/send-code  {email} → 202 {ok, expiresIn}（同邮箱 60s 冷却、3 条/时、每 IP 10 条/时）
POST /api/market/auth/email/register   {email, password, displayName?, code} → Session
POST /api/market/auth/email/login      {email, password}                     → Session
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
| `auth_email_login` | `{email,password,operationId?}` | PublicSession；新 UI 提交应传独立 operationId |
| `auth_email_register` | `{email,password,displayName,code,operationId?}` | PublicSession |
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
