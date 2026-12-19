# Agent 内部文档

### v0.8.1 — 2026-12-19 · 市场/账号双域名容灾、系统代理、验证码交互与开机 DVC 补写

围绕「用户反馈发送验证码没反应」与「开机自启色彩饱和度偏高」两项问题完成全链路加固：线上市场与账号接口支持 `filter-manage-admin.xyls.us.kg` + `filter-manage-admin.6ya.kdns.fr` 粘性主备容灾，客户端全量 HTTP 通道接入 Windows 系统代理，补齐冷启动门控竞态、验证码弹窗交互提示以及开机自启 DVC 有界回读补写与窗口激活同步，并清理仓库内旧本地诊断工具目录。

| 类型 | 端 | 说明 | 涉及文件 | 文档 |
|------|----|------|---------|------|
| 运维 | 生产 OpenResty + Cloudflare | `/opt/1panel/www/conf.d/filter-manage-admin.conf` 增加 `filter-manage-admin.6ya.kdns.fr` 并热重载；Cloudflare Tunnel（version 14）增量添加 `filter-manage-admin.6ya.kdns.fr -> http://172.18.0.1:80` 并创建代理 CNAME，公网 HTTPS 实测 `/api/market/auth/providers`、`/api/feature-flags`、`/api/market/avatars` 均 `200`，`POST /api/market/auth/email/send-code` 正常直达后端 | 服务器 `/opt/1panel/www/conf.d/filter-manage-admin.conf` + Cloudflare Tunnel/DNS | [environments.md](../.rules/environments.md) |
| 改进 | 客户端 Rust | 根因：`PROD_MARKET_API` 原为单域名 `.us.kg` 且 `reqwest` 未启用系统代理、`auth::client()` 10s 超时紧贴 8s 同步 SMTP，叠加冷启动前端按缓存展示登录按钮但 `CLIENT_FEATURE_GATE` 尚未落定导致误拒。`server_env.rs` 新增 `PROD_MARKET_HOSTS`、`ordered_market_api_hosts()`、`remember_preferred_market_host()`、`RuntimeEnv.market_api_hosts` 及基于既有 `winreg` 的 `http_client_builder()`（支持环境变量与 Windows 系统代理且始终绕过回环地址，零新增 crate）；`auth.rs`/`account.rs`/`icc.rs` 接入安全主备切换（`GET` 传输/CF 520..526/530 切备；非幂等写请求仅 `err.is_connect()` 或 CF 522/523/525/526/530 切备，绝不并发双发或重放 `send-code`/`refresh`；OAuth `start`/`link/start` 固定主域名）；`auth::client()` 超时放宽至 `connect=6s / timeout=20s`；`features.rs` 补齐冷启动未落定门控等待 | `src-tauri/src/{server_env.rs,auth.rs,account.rs,features.rs,icc.rs,announcements.rs,cloud_sync.rs,updater.rs,auth_tests.rs}` | [client-auth.md](./api/client-auth.md) |
| 修复 | 客户端前端 | 根因：`AuthModal.tsx` 与 `MyInfoModal.tsx` 用 `<label>` 同时包裹验证码输入框和发送按钮、空邮箱按钮被禁用点击无反馈、发送失败未弹 Toast 仅在底部显示错误。已改为独立 `<label htmlFor>`，空邮箱点击明确提示并聚焦，发码失败同步弹 Toast；`serverEnv.ts` 新增 `marketApiHosts` 与 `fetchMarket()` 粘性容灾并接入 `share.ts`/`remoteAvatars.ts`/`ImportShareModal.tsx` | `src/lib/{serverEnv.ts,serverEnv.test.mjs,share.ts,remoteAvatars.ts,shareAvatars.test.mjs,remoteAvatars.test.mjs}`, `src/components/{AuthModal.tsx,MyInfoModal.tsx,ImportShareModal.tsx}`, `src/hooks/useAccountSettings.ts` | [client-auth.md](./api/client-auth.md) |
| 修复 | 客户端 Rust + 前端 | 根因：开机 0 秒计划任务自启早于 NVIDIA `nvcontainer` 插件加载完成且启动仅写入一次 DVC、`schedule_preset_settle` 只校验 LUT 不校验 DVC，前端仅在静默启动挂载时读一次驱动 DVC。`nvidia.rs`/`color_backend.rs`/`tray.rs` 新增开机自启有界 DVC 回读补写（+1.2s / +3.5s / +7.0s，受 `apply_generation` 保护不覆盖手动/游戏规则，无默认方案分支补齐 DVC 50）；`App.tsx` 窗口唤醒/聚焦且无未保存 DVC 编辑时自动回读驱动真实 DVC | `src-tauri/src/{nvidia.rs,color_backend.rs,tray.rs}`, `src/App.tsx` | — |
| 清理 | 工程 / 协作规范 | 移除仓库内本地诊断工具目录并改为 `.tools/` 忽略（`4d8ba4a`）；同步将面向用户的人性化/口语化公告写作规范沉淀到 `.skills/shared/release-workflow/SKILL.md` | `.gitignore`, `.skills/shared/release-workflow/SKILL.md` | — |

验证：Rust `cargo check --all-targets --locked` 零警告、`cargo test --lib --locked -- --test-threads=1`（230 通过、2 忽略）；前端 `npx tsc --noEmit`、`node --test src/lib/*.test.mjs`（151/151）、`npm run build`、`npm ci --dry-run` 与 `npm run docs:build` 全部通过；备用域名 `https://filter-manage-admin.6ya.kdns.fr` 公网 HTTPS 端到端实测通过。

### 缺陷修复 — 2026-12-12 · 分辨率安全切换、AMD 花屏诱因治理与 15 秒自动回滚保护

修复用户反馈的「AMD 切换分辨率后花屏且重启无法恢复，只能重装系统」严重缺陷：彻底停止未确认前写入 `CDS_UPDATEREGISTRY`，补齐后端独立 15 秒自动回滚看门狗与前端防误触倒计时弹窗，并治理模式枚举、刷新率择优、手拼不完整 `DEVMODEW` 与切模式后 0ms 紧跟色彩写入等高危隐患。

| 类型 | 端 | 说明 | 涉及文件 | 文档 |
|------|----|------|---------|------|
| 修复 | 客户端 Rust | 重写 `EnumDisplaySettingsExW` 安全过滤（剔除 `DM_INTERLACED`/`DM_GRAYSCALE`/低色深/方向不一致，取消 1024 上限截断）、安全刷新率择优（不盲目跳升超当前 Hz）及完整 `DEVMODEW` 复用（匹配 `dmDisplayFixedOutput`、清零 `dmDriverExtra`、剥离 `DM_POSITION`）；实现独立看门狗线程 `ResolutionGuard`（先 `dwFlags = 0` 动态切换、15 秒超时与退出自动还原、仅手动明确确认后写注册表）；命令改为 `async` + `spawn_blocking`；新增 5 项单测 | `src-tauri/src/{icc.rs,lib.rs}` | [icc.md](./api/icc.md#分辨率安全切换模式过滤与-15-秒自动回滚2026-12-12) |
| 修复 | 客户端 Rust | UI 方案与托盘/快捷键/进程监听切换分辨率统一走动态模式（不污染注册表），切模式成功后增加 `250ms` 稳定缓冲再执行 WCS ICC / Gamma LUT / ADLX 写入；UI 方案切换同步接入 15 秒确认保护 | `src-tauri/src/{color_backend.rs,tray.rs}` | [icc.md](./api/icc.md#分辨率安全切换模式过滤与-15-秒自动回滚2026-12-12) |
| 新功能 | 客户端前端 | 新增 `ResolutionConfirmModal` 倒计时确认弹窗（默认聚焦「立即还原」且 `Esc` 立即还原，防止花屏/黑屏盲按确认）；`DisplayResolution` 禁用切换中刷新率下拉并联动确认流程；`App.tsx` 挂载补查 `get_pending_resolution_confirmation` + 订阅 `resolution-confirmation-changed` 防事件竞态 | `src/components/{ResolutionConfirmModal.tsx,DisplayResolution.tsx}`, `src/App.tsx` | [icc.md](./api/icc.md#分辨率安全切换模式过滤与-15-秒自动回滚2026-12-12) |

验证：Rust `cargo check --all-targets --locked` 零警告、`cargo test --lib --locked -- --test-threads=1`（225 通过、2 忽略）；前端 `npx tsc --noEmit`、`node --test src/lib/*.test.mjs`（149/149）与 `npm run build` 全部通过。未触碰宿主屏幕切换，真实 AMD 硬件真机验证待用户实测。

### 新功能 — 2026-12-09 · 内置头像动态管理（R2 存储 + 外链 CDN 扩展）与统一管理台双模式适配

新增全栈内置头像后台管理能力：数据库仅存相对 `object_key`（或可选外部 HTTPS `custom_url`），默认基址由 `AVATAR_PUBLIC_BASE` 控制，复用现有 R2 Worker 链路并支持前端自动压成 `256×256 WebP`，方便后续无痛接入腾讯云 EdgeOne / 七牛云 / 多吉云等存储；同时升级统一管理台 `/icc` 按当前环境能力自动切换「方案广场 / 旧 ICC 市场」。

| 类型 | 端 | 说明 | 涉及文件 | 文档 |
|------|----|------|---------|------|
| 新功能 | Go market API | 新增 `internal/avatars` 幂等建表与 12 款默认头像 seed、30s 缓存与引用计数删除保护；新增 `GET /api/market/avatars` 及 `/api/internal/icc/avatars/items*` 管理端点；`planmarket` 与 `share` 切换为动态头像白名单校验 | API `internal/avatars/*`, `internal/api/avatars*.go`, `internal/api/market.go`, `internal/planmarket/*`, `internal/share/*`, `cmd/market/main.go` | [avatars.md](./api/avatars.md) |
| 新功能 | 管理后台 Admin | 新增 `/avatars`「内置头像」管理页（支持上传至 R2 自动压 `256×256 WebP` 或录入外部 HTTPS CDN 链接、自定义分组、裁切焦点实时预览、停用与引用删除保护、旧后端 404 优雅降级）；`/icc` 路由按环境特征自动适配「方案广场」与旧「ICC 市场」 | Admin `config/routes.ts`, `src/services/avatars*.ts`, `src/pages/avatars/*`, `src/app.tsx`, `src/utils/adminEnv*.ts`, `src/pages/icc/{index*,PlanMarketPage.tsx,legacy/*}` | [avatars.md](./api/avatars.md) |
| 新功能 | 客户端前端 | `src/lib/avatars.ts` + `remoteAvatars.ts` + `useAvatarCatalog.ts` 支持拉取并按环境缓存 `/api/market/avatars`，未变更的内置 12 图保留本地零延迟路径，后台新增头像与分组自动同步至「我的信息 / 分享 / 方案广场」 | `src/lib/{avatars.ts,shareAvatars.ts,remoteAvatars*.ts}`, `src/hooks/useAvatarCatalog.ts`, `src/components/{AccountAvatar,SharedAvatar,AvatarPicker,ShareAvatarPicker}.tsx` | [avatars.md](./api/avatars.md) |

### 缺陷修复 — 2026-12-07 · Windows 11 ACM 下 WCS 默认 ICC 未清除导致开机与开副屏回弹

修复 Windows 11 自动色彩管理（ACM）开启时，恢复默认方案误跳过 WCS 默认 ICC 更新，导致旧自定义 ICC 滞留主屏 WCS 关联并在开机自启及开关副屏时被 Windows Calibration Loader 回弹覆盖的问题。

| 类型 | 端 | 说明 | 涉及文件 | 文档 |
|------|----|------|---------|------|
| 修复 | 客户端 Rust | `query_profile_association` 与 `prepare_icc_profile_standard` 改用 `CPST_STANDARD_DISPLAY_COLOR_MODE`（7）优先、旧系统回退 `CPST_NONE`（4）；`WcsGetUsePerUserProfiles` 失败不再误回退 GDI 虚拟 sRGB；`apply_icc_profile_standard` 复用单次解析的 `target`；新增 2 项 WCS 子类型与 ACM 回归单测 | `src-tauri/src/icc.rs` | [icc.md](./api/icc.md#windows-11-acmhdr-下-wcs-默认-icc-关联与多屏回弹修复2026-12-07) |
| 修复 | 客户端 Rust | 开放 `color_backend::schedule_preset_settle` 给 crate 内调用，托盘/启动/快捷键的非 watcher 标准后端应用补充 250ms/750ms 有界回读补写，防止 WCS 写入后异步 Calibration Loader 覆盖曲线 | `src-tauri/src/color_backend.rs`, `src-tauri/src/tray.rs` | [icc.md](./api/icc.md#windows-11-acmhdr-下-wcs-默认-icc-关联与多屏回弹修复2026-12-07) |
| 改进 | 客户端前端 | `monitors-changed` 监听增加 `selectedMonitorPnpRef`，按物理 `pnp_id` 跟随已选显示器，避免开关副屏触发 `\\.\DISPLAY*` 重编号时选屏偏移 | `src/App.tsx` | [icc.md](./api/icc.md#windows-11-acmhdr-下-wcs-默认-icc-关联与多屏回弹修复2026-12-07) |

验证：Rust `cargo check --all-targets --locked` 零警告、`cargo test --lib --locked -- --test-threads=1`（220 通过、2 忽略）、`live_primary_icc_query_probe` 探针通过，并在本机 Windows 11 24H2（ACM 开启）实测主屏注册表 `ICMProfile` 已恢复为 `sRGB Color Space Profile.icm`；前端 `npx tsc --noEmit` 与 `node --test src/lib/*.test.mjs`（143/143）通过。无 IPC/配置格式变更，未重新打包正式安装包（本机自启计划任务仍指向旧版安装目录，需重装新包验证真实重启自启）。

### 开发中 — 2026-12-06 · 方案广场（Plan Market）全栈实现（`feature/plan-market`）

将历史隐藏的纯 ICC 市场正式升级为「方案广场（Plan Market）」：统一以完整配色方案（色彩参数 + 可选分辨率 + 可选 1 个 ICC）为单位，采用「浏览导入免登录、发布互动强登录、先发后审 + 仅内置场景本地渲染 + 后台两级动态分类管控 + 封禁联动下架 + 独立父子开关 `plan_market` / `plan_market_publish` 前后端与服务端 503 硬门控」架构，并行互补既有「方案分享」且保持 `POST /api/market/submissions/token` 零回归、R2 永不物理删除。

| 类型 | 端 | 说明 | 涉及文件 | 文档 |
|------|----|------|---------|------|
| 新功能 | Go market + 主 API | 新增 `internal/planmarket` 5 张幂等表与两级默认分类 seed（`account_id bigint` 联表实时作者昵称）、17 个公开/用户端点与 11 个管理端点、每账号日限 5 / 在架 30 / IP 30 配额、独立上传令牌、敏感词全字段拦截、管理员下架锁、封禁账号联动下架，以及 `plan_market` / `plan_market_publish` 503 硬门控 | API `internal/planmarket/*`, `internal/api/plan_market*.go`, `internal/api/market_features*.go`, `internal/api/market.go`, `internal/api/admin_users.go`, `internal/features/repo*.go`, `cmd/market/main.go` | [plan-market.md](./api/plan-market.md), [feature-flags.md](./api/feature-flags.md) |
| 新功能 | 管理后台 Admin | 将 `/icc` 路由改造为「方案广场」，实现「方案管理（含官方直发与精选置顶）/ 举报处理（待审角标与一键下架）/ 两级分类管理（大类停用级联提示与删除保护）」三页签，清理旧纯 ICC 审核/上传组件并修正下架不删 R2 文案 | Admin `config/routes.ts`, `src/services/planMarket*.ts`, `src/pages/icc/index*.tsx`, `src/pages/icc/components/{PlanListTab,OfficialPublishModal,ReportReviewTab,CategoryManageTab}.tsx`, `src/global.less` | [plan-market.md](./api/plan-market.md) |
| 新功能 | 客户端 Rust | 新增严格 fail-closed 的 `PlanMarketGate`、解耦旧 `auth_market_request` 的 `plan_market_request` 鉴权代理（白名单 + `none/optional/required` + 8 类结构化错误前缀）、`import_market_plan_icc`（落盘去重并触发云同步通知）与 `fetch_market_plan_icc_base64`（内存模拟不落盘）；移除废弃 `import_market_icc` | `src-tauri/src/{features.rs,auth.rs,auth_tests.rs,icc.rs,lib.rs}` | [plan-market.md](./api/plan-market.md), [icc.md](./api/icc.md), [client-auth.md](./api/client-auth.md) |
| 新功能 | 客户端前端 | 顶栏接入「调色 / 方案广场」一级切换（`hidden` 保活调色未保存滑块状态 + 首屏 `flagsReady` 防缓存开关竞态）；实现两级动态分类条、与 Rust 同公式的纯参数 Canvas 缩略图 + LRU 缓存、发现/我的收藏/我的发布视图、详情对比预览与「仅导入 / 导入并立即应用」、举报、一键带出发布与仅文案编辑弹窗；抽离公共上传/导入工具并清理旧 `MarketImportModal`/`SubmitIccModal`/`market.ts` 死代码 | `src/App.tsx`, `src/lib/{planMarket*,planPreviewCanvas*,planImport*,gatewayUpload.ts,featureFlags.ts,submissions.ts,icon-map.ts}`, `src/components/planMarket/*`, `src/components/{SharePlanModal,ImportShareModal}.tsx` | [plan-market.md](./api/plan-market.md) |

验证：API `go vet ./...`、`go test ./... -count=1`（全 13 包通过，PG 集成测试编译通过且在无 `FILTER_AUTH_TEST_DSN` 时安全跳过）与 `go build ./cmd/server ./cmd/market` 零警告通过；Admin `biome lint`（58 文件零问题）、`tsc --noEmit`、`vitest`（`--no-experimental-webstorage` 下 9/9 文件 41/41 通过）与 `npm run build` 通过；客户端 Rust `cargo check --all-targets --locked` 零警告、`cargo test --lib --locked -- --test-threads=1`（218 通过、2 忽略）、前端 `tsc --noEmit`、`node --test src/lib/*.test.mjs`（143/143 通过）与 `npm run build` 全部通过。尚未推送远端或部署预发/线上，正式发布前需在预发环境连真实 PostgreSQL 跑完 `internal/planmarket` 集成测试与端到端手测。

### v0.7.1 — 2026-12-05 · 安装包体积瘦身（13.99 MiB → 4.28 MiB）

消除静态资源冗余与双份打包、将客户端内置头像缩放到适配尺寸并开启 Rust Release 编译体积优化，在功能与视觉清晰度无损的前提下将 NSIS 安装包从 `13.99 MiB`（`14.67 MB`）压减至 `4.28 MiB`（`4.48 MB`，降幅 `69.4%`）。

| 类型 | 端 | 说明 | 涉及文件 | 文档 |
|------|----|------|---------|------|
| 优化 | 前端 + 资源 | 清理未在客户端引用的 `public/preview/`（0.60 MB）、`public/vite.svg` 以及 `public/game-previews/`（含重复 PNG 3.59 MB 与未使用原图 `sources/` 1.26 MB）；`docs/public/` 独立保留不受影响 | `public/` | — |
| 优化 | 后端 + 前端 | 内置游戏预览图改为单份 1280×720 RGB JPEG（与官网分享页一致，共 517 KB 替换原 3.59 MB PNG）；Rust 引入纯 Rust `zune-jpeg` 解码并新增 `get_builtin_preview_original` 命令，前端改为按需读取并内存缓存，消除前后端双份嵌入 | `builtin_preview.rs`, `lib.rs`, `src-tauri/resources/game-previews/*`, `builtinPreview.ts`, `BuiltinPreviewPicker.tsx`, `ImportShareModal.tsx` | — |
| 优化 | 资源 | 客户端内置 12 款头像按原始宽高比缩至短边 256px 优化 JPEG（1,985.5 KB → 282.0 KB），保持 `objectPosition` 裁切一致且不影响 R2 已发布的高清分享头像 | `public/avatars/*.jpg` | [client-auth.md](./api/client-auth.md) |
| 优化 | 后端配置 | `Cargo.toml` 新增 `[profile.release]`（`panic = "abort"`、`codegen-units = 1`、`lto = true`、`opt-level = "s"`、`strip = true`）显著压减原生可执行文件体积 | `src-tauri/Cargo.toml` | — |

验证：`cargo check --all-targets` 零警告、`cargo test --lib -- --test-threads=1` 209 通过（含新增 JPEG 原图与中性保真单测）；前端 `tsc --noEmit`、`node --test` 131 项全过、`npm run build`、`npm run docs:build`、`verify-share-landing.mjs` 与 `npm ci --dry-run` 全部通过；本地 `tauri build --bundles nsis` 实测安装包为 `4.28 MiB`（`4,484,935` bytes），`dist/` 为 `1.50 MiB`。

### v0.7.0 — 2026-12-04 · 账号登录、云同步 v2、ICC 快捷删除与功能开关全栈门控

本版本正式发布安全客户端账号体系（邮箱验证码注册/登录/找回密码、GitHub/OAuth 绑定、个人资料与本机头像）、云同步 v2（含自动云同步、冲突保护、恢复前本地备份）、ICC 快捷删除、内置分享头像，以及 `client_login` / `cloud_sync` 前后端 + 服务端三层功能开关硬门控。

| 类型 | 端 | 说明 | 涉及文件 | 文档 |
|------|----|------|---------|------|
| 新功能 | 客户端前后端 + Go market | 完整安全登录与个人中心：邮箱验证码注册/登录、未登录邮箱验证码找回密码、GitHub/Linux DO/Linux SB OAuth 登录与账号绑定、昵称/邮箱/密码修改、本机加密「记住密码」与 12 款内置/本地自定义头像；Bearer 令牌仅存 Windows 凭据管理器与 Rust，前端按状态机防竞态 | `auth.rs`, `account.rs`, `auth_callback.html`, `AuthModal.tsx`, `MyInfoModal.tsx`, `AccountMenu.tsx`, `AccountConnections.tsx`, `AvatarPicker.tsx`, `useClientAuth.ts`, `useAccountSettings.ts`, `authLifecycle.ts`, API `internal/userauth/*`, `internal/api/oauth.go`, `internal/api/account_settings.go` | [client-auth.md](./api/client-auth.md) |
| 新功能 | 客户端前后端 + Go market + Worker | 云同步 v2 与自动云同步：内嵌至「设置 → 云同步」，单入口 `push` 增量去重 + 4 并发 Worker 上传/下载（私有桶 `R2_SYNC` 兜底转存），支持 8 秒防抖自动同步、按 `(env, account_id)` 隔离双指纹游标与基线对齐、`409` 冲突自动暂停与右上角非阻断提示、恢复前自动保留最近 5 份本地备份、按账号同步限流与待提交计划上限 | `cloud_sync.rs`, `cloud_sync_model.rs`, `CloudSyncPanel.tsx`, `CloudSyncNotice.tsx`, `useCloudSync.ts`, `cloudSyncState.ts`, API `internal/cloudsync/*`, `internal/api/cloudsync.go`, `worker/src/sync.js` | [cloud-sync.md](./api/cloud-sync.md) |
| 新功能 | 客户端前后端 | ICC 快捷删除：列表悬停非激活、非系统保护的 `.icc`/`.icm` 文件即可弹窗确认删除；后端 `delete_icc_profile` 严格白名单拦截路径穿越与系统默认配置（sRGB/RSWOP），按 `store -> icc` 锁序删除并自动解除关联方案引用与通知自动同步 | `icc.rs`, `ProfileList.tsx`, `lib.rs` | [icc.md](./api/icc.md) |
| 新功能 | 客户端前后端 + 官网 + API + Admin | 分享方案支持挑选 12 款内置头像（仅传 `avatarId` 白名单，R2 托管静态图），导入预览、官网分享页与管理后台同步展示 | `SharePlanModal.tsx`, `ShareAvatarPicker.tsx`, `SharedAvatar.tsx`, `ImportShareModal.tsx`, `shareAvatars.ts`, `public/avatars/*`, `docs/public/share-landing.*`, API `internal/share/*` | [share.md](./api/share.md) |
| 新功能 | 客户端前后端 + Go market | 功能开关三层硬门控：`client_login`（父）与 `cloud_sync`（子）联动，前端/Rust 在开发与正式构建均尊重远程显式 `false` 并支持窗口切回 10 秒节流刷新；Go `cmd/market` 读取共享 `feature_flags`（3 秒缓存、DB 故障 fail-closed）对未开启功能返回 `503 feature_disabled`（OAuth 回调返回 503 HTML），关闭登录时市场投稿查询自动降级匿名 | `features.rs`, `featureFlags.ts`, `useFeatureFlags.ts`, `useClientAuth.ts`, `auth.rs`, `App.tsx`, API `internal/api/market_features.go`, `internal/api/market.go`, `cmd/market/main.go` | [client-auth.md](./api/client-auth.md), [cloud-sync.md](./api/cloud-sync.md) |
| 修复 | 客户端前后端 | 禁止孤儿快捷键与进程规则绑定：根因为方案删除或重命名后前端回写过期 `settings` 导致旧方案名残留并阻断云同步；后端 `prune_orphan_bindings` / `cleanup_orphan_bindings` 在写入、启停及进入「设置 → 快捷键」时自动清理失效绑定，并改用内容白名单迁移旧配置 | `config.rs`, `shortcut.rs`, `process_watcher.rs`, `ConfigManager.tsx`, `SettingsModal.tsx` | [config.md](./api/config.md) |
| 修复 | 客户端后端 + Go market | 审计 P0/P1/P2 收敛：修复云同步 `include_automation` ON→OFF 假分歧及关闭自动同步丢失在途提交游标；修复 OAuth 绑定 401 会话清理与回调 `Cache-Control: no-store` / 品牌错误页；修复 Go `ipLimiter` 多窗口清理误判；为 `openresty-site*.conf` 的 `/api/market/` 补齐 `client_max_body_size 4m` | `cloud_sync.rs`, `auth.rs`, `account.rs`, `CloudSyncNotice.tsx`, API `userauth/service.go`, `api/oauth.go`, Admin `deploy/openresty-site*.conf` | [client-auth.md](./api/client-auth.md), [cloud-sync.md](./api/cloud-sync.md) |
| 改进 | 客户端前后端 | 顶栏「设置」按钮独立回退至工具组，与账号头像菜单分离；内置 OAuth 浏览器回执页统一紫色品牌并支持深浅色；账户安全报错改为静态中文白名单映射 | `App.tsx`, `AccountMenu.tsx`, `auth_callback.html`, `account.rs` | [client-auth.md](./api/client-auth.md) |

验证：API Go 全包 `go vet` / `go test ./... -count=1` 通过；Worker 116 项测试通过；Admin `tsc` / `vitest`（31 项）/ `npm ci --dry-run` 通过；客户端 Rust `cargo check --all-targets` 零警告、`cargo test --lib -- --test-threads=1`（208 通过、2 忽略）、前端 `tsc --noEmit` / `node --test`（131 项）/ `npm run build` / `npm ci --dry-run` 全部通过。

### 架构重构与新功能 — 2026-12-02 · 云同步 v2 重构、设置内嵌与自动云同步

完成云同步端到端重构与自动同步落地，消除一期重复 Worker `HEAD`、两段式冗余写入、串行恢复与未勾规则静默清空问题，并将入口迁入设置侧栏：
- **Worker（`worker/src/sync.js`）**：`upload` 与 `prove` 命中旧公开桶 `R2` 时自动转存一份至私有桶 `R2_SYNC`，确保私有云同步备份免疫公开市场删除。116 项测试通过，已部署版本 `9ce252a8-b9f0-42e8-a594-7a990dba2392`。
- **Go Market 服务端（`internal/cloudsync/*`、`api/cloudsync.go`、`cmd/market/main.go`）**：新增全局不可变对象索引表 `cloud_sync_objects`；新增轻量 `GET /api/market/sync/status`（~120B + `ETag`/`304`）；合并为单入口 `POST /api/market/sync/push`（已有 ICC 走 1 RTT 快路径、0 Worker 请求、0 `upload_plans` 写入；新增 ICC 走 `KnownObjects` + 6 并发 `HEAD` 增量路径）；`syncAutomation=false` 保留云端已有快捷键与进程规则并自动剔除已删方案引用；`Commit` 信任 Worker HMAC 回执取消二次冗余 `HEAD`；新增批量 `POST /api/market/sync/download-tokens` 与 24 小时旧计划定时清理器。Go 全包测试与 `vet` 通过，同镜像 `57c19830ce93` 已依次完成预发端到端验证并推广至线上。
- **客户端 Rust 与前端（`cloud_sync.rs`、`auth.rs`、`config.rs`、`icc.rs`、`CloudSyncPanel.tsx`、`SettingsModal.tsx`）**：接入 v2 协议与 4 并发 Worker 上传/下载；新增 `AppSettings.cloud_auto_sync` / `cloud_sync_automation`、按 `(env, account_id)` 隔离的本地游标 `cloud-sync-cursor.json`、Rust 8 秒防抖（30 秒上限）自动同步引擎、首次开启基线对齐保护（`alignment_required`）、`409` 冲突自动暂停、启动轻检测远端更新提醒与恢复前备份自动保留最近 5 份。前端「云端备份」文案统一为「云同步」，内嵌至「设置 → 云同步」页签，保留头像菜单快捷入口并移除独立 `CloudSyncModal`；隐藏正式版环境标签（`CloudSyncModal`/`ImportShareModal`）。

验证：Worker 116 项测试通过；Go 全包测试与 `go vet` 通过；预发真实数据库 + Worker 端到端全链路验证通过，线上库前后行数一致与公网 `401` 验证通过；Rust `cargo check --all-targets --locked` 零警告、`cloud_sync`（49 项）与 `config::`（6 项）单测通过；前端 `tsc --noEmit`、`npm run build` 及 117 项 Node 单测全部通过。契约见 [cloud-sync.md](./api/cloud-sync.md)。

### 缺陷修复 — 2026-12-01 · 禁止孤儿绑定、快捷键页自动清理与旧配置白名单迁移

修复方案重命名/绑定快捷键后把孤儿绑定写回 `app.json` 导致热键占用与云备份校验失败的问题，并补齐清理闭环：
- 后端 [config.rs](../src-tauri/src/config.rs) 新增 `prune_orphan_bindings` 与 IPC `cleanup_orphan_bindings`：`save_app_settings` 写入前强制剔除孤儿快捷键/进程规则/托盘方案并去重快捷键；`delete_config` / `rename_config` 同步注销或重注册系统全局热键并重订进程监听；`init_shortcuts` 启动时自动清理历史残留；`update_process_rule` 校验目标方案存在；`migrate_legacy_files` 改用内容特征白名单 + `app.json` 存在即跳过，消除 `feature-flags.json` 误报。
- 前端 [ConfigManager.tsx](../src/components/ConfigManager.tsx) 重命名方案后同步更新本地 `settings` 引用再保存；[SettingsModal.tsx](../src/components/SettingsModal.tsx) 打开设置及进入「快捷键」Tab 时自动调用 `cleanup_orphan_bindings`，有清理时弹 Toast 提示，且 `bind_shortcut`/`unbind_shortcut` 后直接读取后端最新设置，不再以过期状态覆盖磁盘。
- [cloud_sync_model.rs](../src-tauri/src/cloud_sync_model.rs) 拆分快捷键/进程规则的云备份校验报错文案，明确指出缺失方案名或重复绑定。

验证：`npx tsc --noEmit` 通过；Windows `cargo check --all-targets --locked` 零警告通过；`cargo test --lib --locked config::`（6 项）与 `cloud_sync_model::`（37 项）共 43 项单元测试全部通过；`git diff --check` 无格式问题。未启动本地应用或桌面交互，重启 `tauri dev` 后生效。契约见 [config.md](./api/config.md#cleanup_orphan_bindings)。

### 界面调整 — 2026-11-30 · 授权页统一 Web 紫色品牌

用户明确授权页应沿用 admin 与分享面板的紫色视觉，将此前参考桌面主题的蓝色方案替换。浅色主色 `#7c3aed`、白字、浅紫底、白卡片及正文取自 admin 实际 token；深色改为淡紫 `#a78bfa`，背景/卡片/正文取自官网分享页。按钮、确认图标及焦点环统一紫色，顶部淡紫背景、18px 卡片圆角（窄屏 14px）及轻阴影沿用分享面板处理；保持「授权成功」简洁文案。`DESIGN.md` 新增浏览器授权页规则，client-auth 契约和同步信号同步，后续以 Web 品牌为准。

验证：Windows `cargo check --all-targets --locked` 通过，无编译警告；静态 CSS/JS、文案与主题来源比对通过，浅色五个颜色与 admin token 一致，深色四个中性色及卡片处理与分享页一致。深浅色按钮对比度为 5.70:1/5.90:1，正文为 5.47:1/5.60:1。未启动浏览器或桌面应用，刷新本地 HTML 可预览，实际回调需重启开发客户端。

### 界面调整 — 2026-11-30 · 授权成功文案与主题色

根据用户反馈，将浏览器回执标题改为「授权成功」，正文简化为「请返回 Filter Manage，继续刚才的操作。」，按钮改为「关闭页面」，移除底部重复说明。配色改为当前 `src/index.css` 的实际主题 token，修正旧设计文档与运行时色值不一致：浅色深蓝配白字、深色淡蓝配深色字，确认图标统一用蓝色，浅色背景与文字同步对齐客户端。标题表示浏览器授权完成，登录/绑定最终结果继续由客户端事件确认。

验证：Windows `cargo check --all-targets --locked` 通过，无编译警告；HTML/CSS/JS、文案及关页降级检查通过。深浅色各六个语义色逐一与运行时样式比对一致，按钮对比度分别为 7.74:1/7.51:1，正文为 10.03:1/8.48:1。仅更新静态内置页面，未启动浏览器或桌面应用；本地 HTML 预览刷新生效，实际回调需完整重启开发客户端再授权。

### 界面调整 — 2026-11-30 · 浏览器授权回执

将原生 OAuth loopback 的无样式 HTML 改为独立内置品牌回执页 `src-tauri/src/auth_callback.html`，复用项目图标与深浅色语义配色，适配窄屏及减少动态效果偏好。页面说明授权已收到、最终登录或绑定结果以客户端为准；点击「完成并关闭」尝试关闭标签，浏览器拒绝时提示手动关闭。页面不请求外部资源或唤起客户端，回执响应禁止缓存及来源泄漏，并设置限制资源/连接/嵌入的 CSP；尽力移除当前浏览器历史条目的 ticket 查询参数。契约见 [客户端登录](./api/client-auth.md#浏览器授权回执页2026-11-30)。

验证：Windows `cargo check --all-targets --locked` 与该 Rust 文件的 rustfmt 检查通过，无新增编译警告；41 项现有账号/授权回归全部通过。静态 HTML/CSS/JS 检查和四种脚本场景（正常回调、历史条目更新受限、关闭受限、独立文件预览）通过，深浅色按钮及正文对比度均达到 4.5:1。遵循用户偏好，未启动浏览器或桌面应用，实际界面由用户手测。本次仅改客户端原生内置页面，需完整重启开发客户端后重新发起授权；服务端无需部署，正式安装包未发布。

### 线上部署 — 2026-11-29 · GitHub 绑定与账号安全

用户授权后，线上 market 直接提升预发验证过的同一镜像 `ee820a0a0dd6`，版本 `oauth-binding-prod-20261129`，未重新构建或夹带未完成云同步。此次服务端同时包含个人资料、邮箱/密码安全和内置分享头像依赖。GitHub 沿用既有应用凭据和回调；Linux DO/SB 保持关闭，生产 API/admin 与所有预发容器保持原 ID、镜像及启动时间。源码未提交/推送，官网展示代码和正式客户端安装包未发布。

发布前确认生产账号 ID 已为 bigint，不会进入历史 text-ID 重置迁移；生产数据库 custom dump 已备份并验证归档，留在服务器用户私有目录。新增结构迁移后，账号、身份、会话、投稿、contributor、ICC 和分享的原有行指纹一致，三条原分享公开响应兼容。36 项线上检查通过，包含原登录、准确回调/PKCE、绑定发起及合成票据完成、账号保留、令牌轮换、旧令牌与重放拒绝；未发邮件，临时账号/身份/会话/state/票据已清理，清理后原始业务数据指纹仍一致。公网资料/绑定未登录返回 401，目录与公告 200，真实 GitHub 授权由用户手测。

发布记录、私有备份及 compose override/rollback 位于服务器本机 `~/.local/state/filter-manage-releases/oauth-binding-prod-20261129/`；回退镜像 `filter-manage-market:before-oauth-binding-prod-20261129`，加法迁移保留以兼容回退。线上 market 使用固定版本镜像并暂时关闭 Watchtower，防止旧 latest 自动覆盖，后续标准 CI rollout 可恢复。全程没有启动或操作本地应用。

### 账号登录与绑定 — 2026-11-29

补充当前账号的第三方授权绑定入口，避免“未绑定”只有状态、用户误用退出再登录而创建另一个账号。共享 OAuth provider 选择支持 GitHub、Linux DO、Linux SB；未配置应用的选项保持关闭。绑定前验证当前密码或近期第三方登录；服务端会话绑定票据与普通登录票据隔离、冲突不合并、事务内轮换令牌并保留账号归属。Linux DO 端点已通过公开 OIDC 发现确认；Linux SB 文档需要登录，当前适配器要求显式配置 HTTPS 端点并在正式启用前核对其协议，不宣称已完成该站实测。

预发 market 已发布 `oauth-binding-20261129`（镜像 `ee820a0a0dd6`），基于独立账号安全 worktree 构建，包含既有分享头像补丁，不带未完成云同步。GitHub 复用既有应用凭据和回调；本次 gh 只核对仓库、Actions 与部署 secret 名称，源码未提交/推送，采用已用过的 SSH 制品发布路径。仅 market 容器更新，生产与其他预发容器 ID、镜像和启动时间保持原样。数据库仍为 `filter_manage_staging`；Watchtower 继续关闭自动替换，回退镜像和持久发布记录可用。

验证：客户端 129 项 Node 回归及 tsc/Vite 构建通过；Go userauth/API/share 全包在远程专用隔离测试库通过，vet 和 Linux market 构建通过。部署后 43 项接口检查通过，覆盖登录/绑定授权地址及原回调、PKCE、会话隔离、绑定保留账号、令牌轮换/其他会话吊销、票据重放、冲突不合并及近期登录要求；临时账号、身份、会话、state 和票据已清理。公网绑定两接口未登录均为 401，生产仍为旧版 404。未启动本地应用或进行桌面交互，临时界面夹具源码已移除；真实 GitHub 用户授权留给用户手测。Linux DO/SB 尚未启用，正式客户端与生产绑定未发布。

### 预发部署 — 2026-11-28 · 内置分享头像与 R2 静态素材

分享方案新增独立内置头像选择，默认沿用本机内置选择，本机自定义图片回退稳定的内置风景图。请求只携带 `avatarId`；服务端按 12 个编号白名单校验，数据库幂等增加 `avatar_id`，旧分享空值兼容。客户端导入预览使用内置图，官网和预发分享页通过白名单读取 R2 `avatars/v1/<id>.jpg`。自定义图片、data URL、本机路径和完整头像偏好继续不进入分享或云备份，选择器不增加许可入口。

12 张图片及 catalog/署名/许可共 16 个对象已实际发布到现有 R2 桶，设置一年 immutable 缓存；公网逐文件 SHA-256 与本地源文件完全一致。发布脚本拒绝覆盖不同内容，支持上传和公网校验分开执行。后续社区可直接复用公开编号及静态映射，当前分享仍为匿名，不宣称登录账号归属。

预发 market 和 admin 已部署本次 `share-avatar-20261128` 本地构建快照，分别为 `f7b6a6d3eaed`、`8e48bcc702d4`。服务端基于既有账号安全快照 `3d7c945` 加本次分享补丁，未包含云同步开发内容；同一补丁已同步回主 API checkout，并核对两处源码内容一致。生产 API/market/admin 容器 ID、镜像和启动时间在部署前后保持原样。预发数据库明确为 `filter_manage_staging`，线上数据库未写入。

本次未提交或推送源码，沿用运行镜像的基础层，分别替换预发 market 二进制和 admin 静态产物。两服务使用版本镜像及 compose override，临时关闭 Watchtower 自动替换，避免旧 staging 标签把本次预发覆盖；基础 compose 未改，后续标准 CI rollout 可恢复。回退镜像、部署前后状态及 override 保存在服务器本机 `~/.local/state/filter-manage-releases/share-avatar-20261128/`，不含凭据。

验证：126 项前端回归、客户端 tsc/Vite 构建、官网构建与落地页校验、admin 两项头像测试及 tsc/构建、Go share/API 全包真实远程隔离库测试和全模块 vet 通过。浏览器实测分类选择、生成请求只有编号、接收头像、本机自定义回退；临时预览源码已移除。预发公网验证空值/二次元/风景创建 201、详情及页面 200，外部 URL/data URL/路径/未知编号 400；临时分享全部清理且原链接恢复 404，已验证公网实际 JS 包包含 R2 映射。正式客户端安装包与生产官网/服务尚未发布，当前开发客户端切预发可联调。客户端构建仅保留既有 Browserslist 过期及单包大小提示。

### 界面调整 — 2026-11-28 · 头像入口与选择器

按用户反馈移除头像选择器内的作者、许可说明及「素材与许可」入口，来源/署名/许可继续保留在随包 README、catalog 和许可文本中。右上角顺序调整为「截图 → 消息 → 设置 → 分隔线 → 我的」，设置与工具按钮放在一起，头像位于最右侧。头像增加 1px 细边框与 2px 内留白，悬停边框提亮，展开账号菜单时显示轻量高亮环；按钮保持 32×32，与相邻顶栏按钮对齐。

验证：9 项头像回归、TypeScript 检查和 Vite 生产构建通过。浏览器实测设置/头像换位后的顺序、统一 32px 按钮、头像菜单展开/收起和选择器精简布局正常，临时预览源码已移除。

### 开发中 — 2026-11-28 · 二次元、海滩与山水头像

按用户反馈替换首次内置的 Thumbs 卡通素材，改为二次元 4 张、海滩 4 张、山水风景 4 张，包含落日海岸、张家界、黄山和水墨山水。选择器增加分类、大缩略图和名称，默认使用海滩/风景；旧内置 ID 回退默认，自定义图片继续保持本机存储。全部图片随包内置；`public/avatars/catalog.json` 记录作者、许可、原图页面和显示位置，界面提供署名及「素材与许可」入口。素材为 Commons 标注公有领域/CC0/CC BY/CC BY-SA 的图片；保留署名和图片自身许可，不请求头像外链。Imagegen 原创制作尝试返回 404，未使用该接口结果或改用 API 付费生成。

浏览器实测三类切换、圆形预览、选择保存、再次打开选中状态和完整许可说明正常；9 项头像回归覆盖三类资源/许可记录、默认图回退、离线及本地自定义隔离等行为。没有改动账号接口或云备份内容。

最终验证：123 项前端 Node 测试、TypeScript 检查与 Vite 生产构建通过；构建产物包含全部 12 张新图及许可记录，不再包含旧卡通 SVG。现有 Browserslist 数据过期与单包体积提示保持。

### 开发中 — 2026-11-27 · 内置头像与本地自定义

首次实现「我的信息」头像预览选择、从本地图片设置、恢复默认和取消；保存后顶栏与资料头像同步。最初采用的 12 款 DiceBear Thumbs 素材已于 2026-11-28 根据用户反馈替换，见上方记录。自定义 PNG/JPG/WebP 最大 5 MB，本机检查签名及尺寸后居中裁切、重编码为 256×256，不保留源文件名/路径或 EXIF，按账号/环境独立持久化。头像只在本机生效，不进入账号资料接口、原生凭据或云端备份。契约及存储边界见 [客户端登录](./api/client-auth.md#本机头像2026-11-27)。

浏览器实测通过：内置选择与保存、刷新恢复、自定义图像导入/裁切/保存/刷新、大小头像一致、实际资料窗口布局。纯色测试图转换为 256×256、943 字符的本地 WebP，未调用真实账号接口或上传图片。新增头像回归覆盖离线操作、素材许可/静态内容、本地账号环境隔离、无效格式与超限限制、存储失败和图像资源释放。

完成验证：122 项前端 Node 测试通过，TypeScript 检查与 Vite 生产构建通过，产物包含 12 款 SVG 及许可说明。构建仅保留现有 Browserslist 数据过期与单包体积提示；未修改服务端、原生协议或新增依赖。

### 开发中 — 2026-11-27 · 个人资料缓存

「我的信息」按账号/环境通过 localStorage 长期保存公开资料，无自动删除期限，重启和会话续期后直接复用；超过一天未校验时保留已有资料并后台刷新，并发加载共用一次 IPC。资料和账号安全修改成功后立即持久化已确认字段，退出或鉴权失效时清理当前账号，账号/环境切换读取各自缓存。存储损坏重新获取，存储不可用退回内存，网络失败保留已加载内容并允许重新加载。令牌、密码、验证码和随登录时间变化的重新认证标志不持久化，安全请求继续由服务端验证。改动位于客户端 `auth.ts` 与 `useAccountSettings.ts`，服务端及原生协议不变，详见 [登录契约](./api/client-auth.md)。

验证：114 项前端 Node 回归通过，覆盖重启恢复、半年旧数据离线保留、账号/环境持久化隔离、退出清理、公开字段白名单、损坏/不可用存储降级、并发合并、强制刷新、修改后更新和旧请求隔离；TypeScript 检查与 Vite 生产构建通过。构建仍有现有 Browserslist 数据过期和单包大小提示，本次未新增依赖或改动打包配置。

### 预发部署 — 2026-11-25 · 个人资料与账号安全

服务端账号功能快照 `codex/account-settings-staging` / `3d7c9452` 已于 2026-11-24 23:49（北京时间）部署既有预发 API/market。预发 market 运行镜像 `2ffa0b4b2daa`，主 API 为 `258d2dcd776c`；不包含本地尚未上线的云同步改动。部署版本及验证细节见 [登录契约](./api/client-auth.md#预发部署与联调2026-11-25)。

58 项公网 HTTP/独立预发数据库联调检查通过，覆盖注册验证状态、Unicode 昵称修改、邮箱绑定/更换、首次设密码/改密码、错误凭据不改变账号、令牌轮换与其他会话吊销、邮箱冲突，以及 refresh 不延长无密码账号的重新认证窗口。测试使用临时邮箱账号和 OAuth 身份夹具，验证码由受控数据库夹具注入，未发送真实邮件或完成真实 GitHub 授权；临时账号、身份、会话及所有测试验证码已清理，未重置账号序列。

CI run `45428435683` 镜像推送后因 GitHub 构建缓存导出 504 报失败，SSH rollout 被跳过；`watchtower-staging` 随后完成两容器更新（`Updated=2, Failed=0`）。本记录以运行版本和联调结果确认预发已部署，不声称 CI 全绿。线上 API/market 容器 ID、镜像与启动时间在验证前后不变，未写线上数据库；线上新接口和客户端安装包仍未发布。开发客户端请切预发并完整重启原生 `tauri dev`，仅刷新前端不能更新新增 IPC。

### 开发中 — 2026-11-24 · 个人资料与账号安全

沿用既有邮箱/GitHub 账号与原生安全凭据体系，补齐「我的信息」真实资料编辑和账号安全流程；生产/预发环境不进入资料界面。

| 类型 | 端 | 说明与原因 | 关键文件 | 文档 |
|---|---|---|---|---|
| 功能 | 客户端前端 | 可编辑昵称、绑定/验证/更换邮箱、首次设密码/改密码；真实加载/错误/成功状态，保留旧投稿与备份入口 | MyInfoModal.tsx、useAccountSettings.ts、accountSettings.ts、auth.ts | [登录契约](./api/client-auth.md) |
| 功能 | 客户端原生 | 六个明确 IPC；令牌仍仅在 Rust/keyring，独立操作取消和旧结果保护，安全更新持久化后发公开会话 | account.rs、account_tests.rs、auth.rs、lib.rs | [三端交接](./handoff/account-settings-frontend.md) |
| 功能 | Go market | 资料与账号安全接口、邮箱验证状态和按账号/用途隔离验证码；强认证、原子安全更新、当前轮换及其他会话吊销 | userauth/account_settings*.go、api/account_settings.go、repo.go | API 仓库 docs/client-auth.md |
| 修复 | Go market | 账号锁先于会话锁；邮箱登录同事务锁定账号并验证密码，防旧密码在安全变更后创建会话 | userauth/service.go、account_settings_service_integration_test.go | [登录契约](./api/client-auth.md) |

验证已使用用户明确授权的新建远程隔离数据库、专用账号与本机 SSH 隧道；测试库名/loopback 保护保持，单项测试创建并清理独立 schema。定向注册验证、昵称修改、GitHub 类型账号绑定邮箱与首次设密码、验证码隔离/错误上限、邮箱冲突、密码失败回滚、其他会话吊销、并发修改与旧密码登录竞态已通过。

最终验证：Windows cargo check --all-targets --locked 无错误或编译警告；Rust 全量 192 通过、3 项既有探针/跨组件测试默认忽略。前端 96 项 Node 回归与 tsc/Vite 生产构建通过；三端密码字符/UTF-8 字节边界已对齐，注册/绑定/设密码按同环境与归一化邮箱共享 60 秒发送冷却。远程 API 与 userauth 全包测试通过；repo/schema 16 项及三组并发各 10 轮通过；Go vet 通过。

全量 Go 远程集成另有 3 项既有 cloudsync 回归失败：TestRepoPlanAccountEnvironmentAndExpiry、TestRepoReceiptExpiryIsRecheckedAfterSnapshotLockWait 的短时间窗口，以及 TestRepoNativeLargeManifestRoundTrip 的大快照超时；本次未修改 cloudsync 实现或这些测试，不声称全量 Go 集成通过。新接口尚未部署线上/既有预发服务，客户端尚未发布。

### 服务端配置 — 2026-11-24 · 线上 GitHub 登录

线上 market 补齐 `OAUTH_GITHUB_CLIENT_ID` / `OAUTH_GITHUB_CLIENT_SECRET`，复用已有 GitHub 应用配置；保留私有回退备份并重建线上 market 容器，运行镜像未变化。服务端环境变量模板补充两项 OAuth 配置。

| 类型 | 端 | 说明与原因 | 关键文件 | 文档 |
|---|---|---|---|---|
| 配置 | Go market | 线上此前缺少 GitHub 凭据，providers 仅返回邮箱，客户端按返回值隐藏 GitHub 入口；现已返回 email/github | 服务器 market.env、API 仓库 .env.example | [登录契约](./api/client-auth.md) |

验证：线上与预发的公开 providers 均返回 email/github，start 均为 302 到 GitHub，redirect_uri 各自对应本环境 HTTPS callback，state 与 S256 PKCE 存在。尚未使用真实 GitHub 账号完成授权及 ticket 兑换；本次不代表新版客户端或云端备份服务发布。

### 开发中 — 2026-11-20 · 登录与云端备份一期

基于 v0.6.3 迁回 `34055a0` / `e10ae57` 中的安全登录与生命周期实现，保留已发布颜色恢复、显示后端及内置预览。新增显式手动备份和合并恢复；第一期整份快照 revision 防覆盖，不自动双向同步。

| 类型 | 端 | 说明与原因 | 关键文件 | 文档 |
|---|---|---|---|---|
| 恢复功能 | 客户端前后端 | 邮箱验证码注册/密码登录、GitHub 授权、会话恢复及单次刷新；Bearer 仅在 Windows 凭据管理器与 Rust，环境/账号/意图变化取消旧任务 | auth.rs、auth_tests.rs、authLifecycle.ts、useClientAuth.ts、AuthModal.tsx、AccountMenu.tsx | [登录契约](./api/client-auth.md) |
| 新功能 | 客户端前后端 | 预览全部有效本机 ICC（含未被方案引用的文件）与方案；上传需显式确认，本机内容变化或云端版本冲突后刷新并重新确认 | cloud_sync.rs、cloud_sync_model.rs、CloudSyncModal.tsx、cloudSyncState.ts | [云同步契约](./api/cloud-sync.md) |
| 新功能 | Go market | 账号及环境隔离、不可变上传计划、HMAC 回执与持有证明、数据库 revision CAS、幂等提交及按账号授权下载 | internal/cloudsync/、api/cloudsync.go、cmd/market/main.go | API 仓库 docs/cloud-sync.md |
| 新功能 | Worker/R2 | 私有 R2_SYNC binding；同内容全用户共用文件，已有公开对象直接复用；验证持有证明，精确 scope/hash/size/environment 授权及条件写 | worker/src/sync.js、token.js、wrangler.jsonc | API 仓库 worker/README.md |
| 修复 | 客户端后端 | 本地合并前复核配置及 ICC 清单，失败撤销本次安装；同内容异名复用，同名异内容另名，保留本机默认/自启/后端；配置与文件写入锁消除应用内恢复竞态 | cloud_sync_files.rs、config.rs、icc.rs | [云同步契约](./api/cloud-sync.md) |
| 修复 | Go market | 目录删除不能物理删除其他账号、分享或独立环境引用的文件；一期只删元数据，不自动 GC | market/service.go、repo.go | API 仓库 docs/cloud-sync.md |
| 配置 | 客户端/Go | client_login/cloud_sync 默认关闭；开发构建可本地进入，正式版仅显式 true；预发须明确 CLOUD_SYNC_ENV=staging | featureFlags.ts、features/repo.go、config.go | [功能开关](./api/feature-flags.md) |

验证记录：Windows Rust 全量测试 174 通过、3 项默认忽略（两个只读硬件探针、一个显式本机跨组件测试），cargo check --all-targets --locked 无错误或 Rust 编译警告；前端 67 项 Node 测试及 tsc/Vite 构建通过；Worker 115 项测试通过；Go 全量测试与 vet 通过，开启独立本机 PostgreSQL DSN 执行真实 schema/CAS/并发/回滚测试。另显式运行 Rust 原生跨组件测试 1 通过，串联真实 Go market HTTP、本机 PostgreSQL、实际 Worker handler 与内存桶：两个测试账号邮箱密码登录、上传/持有证明/提交、内容只存一份、旧版本 409、幂等提交、私有下载哈希校验及退出后 401。审查后另补 Unicode 名称对齐、快照封装空间、Default.icc 哨兵名复用、长任务重开预览恢复、设置事务及默认快捷键回归。

实现未部署线上，未使用真实账号发送邮件或进行 GitHub 用户授权。真实云端联调前需创建关闭所有公网访问的新私有桶、部署 Worker 与 market、预发明确环境变量并启用测试开关。旧公开 ICC 继续兼容，不宣称既有公开文件已私有化；自动 GC 与过期计划清理不在一期。

### v0.6.3 — 2026-11-19 · 启动默认颜色恢复（已发布）

此前启动仅将前端参数读取为默认值，没有在 watcher 初始化前同步恢复实际颜色；Windows 的持久 ICC 关联和驱动颜色状态可能遗留游戏配色。普通启动及开机自启现先复用默认方案恢复入口，再启动 WMI/reconcile；已有游戏仍可正常按规则应用方案。恢复失败留日志并继续启动监听，无新命令或字段。

| 类型 | 端 | 说明 | 关键文件 | 文档 |
|---|---|---|---|---|
| 修复 | 客户端后端 | 启动时实际恢复保存的默认颜色，再由当前游戏规则接管 | lib.rs | [ICC](./api/icc.md#启动默认颜色恢复2026-11-19) |

验证：3 个启动回归测试在原有启动行为下失败、修复后通过，覆盖保存的自定义默认值、游戏已运行时的接管顺序及默认恢复失败后的监听继续工作。Windows `cargo test --lib --locked` 104 通过、2 个硬件只读探针默认忽略；`cargo check --all-targets --locked` 无错误及 Rust 编译警告。tsc/Vite 与 Windows release/NSIS 构建通过，测试安装包保存在 `.writing/startup-default-2026-11-19/`。用户于 2026-11-19 使用测试包复测后确认修复，明确授权发布补丁版 0.6.3。正式发布验证见 [v0.6.3 发布记录](./releases/v0.6.3-release.md)。

正式发布：GitHub Release、Windows 签名构建、更新服务及 R2 上传通过；正式安装包 minisign 验签成功，R2 下载哈希与 GitHub 资产摘要一致。双更新域名验证 0.6.2 可升级、0.6.3 不重复升级；公告与签名一致。夸克、阿里、百度、蓝奏、UC、Yandex 已同步，115/豆包/悟空延续授权故障。官网下载入口与更新日志已同步，无新增待归档开发计划或交接。

### v0.6.2 — 2026-11-15 · 方案颜色稳定性与预览配套（已发布）

基于无登录分支整合客户端颜色修复与内置场景预览，保留线上已有官网分享页构建/路由。用户已于 2026-11-15 审阅公告并授权发布；已按 release-workflow 完成配套服务、官网及客户端正式发布和更新/签名检查。

| 类型 | 端 | 说明与根因 | 关键文件 | 文档 |
|---|---|---|---|---|
| 修复 | 客户端后端 | 方案重复 ICC 关联与中间曲线写入触发短时回退；实时查询目标输出配置、同名跳过关联、最终一次写入，保留有限偏差恢复 | icc.rs、color_backend.rs、nvidia.rs | [ICC](./api/icc.md) |
| 修复 | 客户端后端 | 游戏启动/模式变化/前台切换可能覆盖曲线；按输出身份和操作代号有限恢复，手动操作取消旧任务 | process_watcher.rs、color_recovery.rs、foreground_watch.rs | [ICC](./api/icc.md) |
| 修复 | 客户端后端 | AMD PnP 枚举旧监视器在前造成 ADLX 错屏；只选择活动监视器 | nvidia.rs、display_identity.rs | [AMD](./api/amd.md) |
| 改进 | 客户端前后端 | 不支持的分辨率不阻断颜色应用，导入时剔除不支持的分辨率/刷新率 | icc.rs、ImportShareModal.tsx | [ICC](./api/icc.md) |
| 新功能 | 客户端前后端 | 三场景本地渲染、缓存和切换；优化切换组件位置与图片稳定性 | builtin_preview.rs、builtinPreview.ts、BuiltinPreviewPicker.tsx、SegmentedTabs.tsx | [公告草稿](./releases/v0.6.2-announcement.md) |
| 修复 | 官网 | 无登录分支缺少主分支已部署的 /s 构建钩子/Edge 路由；恢复静态壳与元数据注入，场景图片作为无封面时的预览卡片 | copyShareLanding.mjs、share-shell.html、edge-functions/s/[[default]].js | [发布计划](./releases/v0.6.2-release-plan.md) |
| 修复 | 配套 API | 投稿 JSON 的 previewScene 未接收/保存；补齐投稿及条目列、所有读取、审核通过新建/既有条目保留逻辑，空字段兼容旧客户端 | api/market.go、market/model.go、market/repo.go | API 仓库 docs/submission-preview-scene.md |
| 修复 | 管理后台 | users.ts 换行被 NUL 替换及测试断句导致构建失败；还原换行和断言，保留数字账号 ID 及原有布局调整 | users.ts、users/index.test.tsx | [发布计划](./releases/v0.6.2-release-plan.md) |
| 改进 | 管理后台 | 审核及条目列表接收场景，展示场景名称；无上传封面时使用本地场景原图 | services/icc.ts、SubmissionReview.tsx、icc/index.tsx、public/game-previews | API 仓库 docs/submission-preview-scene.md |

用户最终报告：13 次方案点击，14 次跳过相同 ICC 关联；24 次曲线保持检查，0 次补写；21 次延迟回读偏差均为 0，0 次颜色操作错误，用户确认已恢复正常。此证据来自标准后端；NVIDIA 实验模式默认开关仍关闭，不宣称全部硬件已验证。

客户端不引入登录命令、凭据依赖或账号界面。API 现有账号功能可先于客户端上线；本轮不改账号迁移，不再次执行线上迁移。旧账号/管理员分支的功能已整合到 API main，本轮修复基于该 main，不重复合并旧分支。

完整验证、正式下载、云盘同步例外与归档记录见 [发布记录](./releases/v0.6.2-release-plan.md)。

### 开发中 — 2026-11-14 · 无登录颜色修复分支

基线为 v0.6.1 登录接入前的 `b2afd7f`，移植分辨率兼容、分享导入分辨率预检与监听颜色有限恢复，并提取后续修复。

| 功能 | 说明 | 文档 |
|---|---|---|
| NVIDIA ICC 后端 | 本机后端选择、能力查询、严格远程开关、输出身份及所有权恢复 | [icc.md](./api/icc.md) |
| 自动监听颜色恢复 | 所有权快照、事件重开检查窗口、总预算与手动优先 | [icc.md](./api/icc.md) |
| AMD 饱和度错屏修复 | PnP 选择活动监视器，跳过残留旧设备 | [amd.md](./api/amd.md) |

本分支不引入客户端登录、凭据依赖或内置效果图功能。整合后的构建与模拟测试结果由主 Agent 记录；真实 NVIDIA 输出效果需相应硬件验证。
验证：Windows cargo check --all-targets --locked 无错误、无警告；cargo test --lib --locked 82 通过，1 个真机测试默认忽略；显式 AMD 只读探针 1 通过，识别活动 Q27G41ZDE 并读到饱和度 0–200（默认/当前 100）。pnpm run build 通过（保留既有 Browserslist 与包体积提示）。未验证 NVIDIA 真机调色效果，未发布安装包。

### 开发中 — 2026-11-14 · 手动方案切换排查与系统校准开关修正

用户报告中 13 次手动方案点击均有执行，最终参数一致，系统即时回读没有报错；视频显示方案滑块/选中状态切换，但不能据此断言画面已采用这些参数。旧路径每次方案以四次 LUT 写入逐项修改，并先复位 DVC 再写目标值；当前分支已统一应用。新查出无 VCGT 的 ICC 路径重复关闭再开启系统校准管理开关，现改为当前滑块曲线的同步应用。新增仅调试会话启用的方案应用后延迟回读，以区分后续系统曲线覆盖与系统回读一致但画面无效。旧高级颜色位不能单独证明 HDR。

| 改动 | 说明 | 文档 |
|---|---|---|
| 无 VCGT ICC | 同步移除旧基底、保留滑块，失败回滚 | [icc.md](./api/icc.md) |
| 延迟回读 | 250/1000ms，当前会话与代号限制，只读 | [debug.md](./api/debug.md) |

用户笔记本的真实屏幕回归仍需要新构建，不能把即时/延迟回读一致宣称为画面验证。

验证于 2026-11-15：cargo test --lib --locked 86 通过、1 个 AMD 真机只读测试默认忽略；cargo check --all-targets --locked 无错误与编译警告；pnpm exec tauri build --no-bundle 成功，生成包含本轮修正与延迟诊断的测试 EXE。用户笔记本画面效果仍待复测。

### 开发中 — 2026-11-15 · 手动方案曲线短时重置修正

用户新日志三次确认：最终中间调从 168 在约 250ms 内回到 128，操作代号不变；HDR 关闭，SDR 高级颜色开启。修正标准方案路径重复关联同一个 ICC、写旧曲线和中途 DVC 复位；改为实时关联查询、按需更新，目标 DVC 后写最终曲线。手动方案增加 250/750ms 两次有限偏差补写，门闩内复核操作代号、稳定身份和后端；滑块/新方案操作取消旧任务，读取失败不猜测。登录仍不包含在此分支。

| 改动 | 说明 | 文档 |
|---|---|---|
| ICC 关联和准备 | 相同有效关联不重设，准备不写曲线 | [icc.md](./api/icc.md) |
| 手动方案短时补写 | 偏差大于 2 才补写，最大两次，新操作取消 | [icc.md](./api/icc.md) |
| 调试日志 | 区分关联变化、曲线保持和有限补写 | [debug.md](./api/debug.md) |

验证：cargo test --lib --locked 94 通过、1 个 AMD 真机只读测试默认忽略；cargo check --all-targets --locked 无错误与 Rust 编译警告；pnpm exec tauri build --no-bundle 成功，前端 tsc/Vite 与 Windows release EXE 构建完成。新增关联复用/外部变更/查询失败与补写取消/量化/读写失败回归验证；用户实际屏幕效果仍待 v2 测试包复测。

### 开发中 — 2026-11-15 · ICC 查询兼容与单向闪动排查

用户确认 v2 方案可以持续应用，但自定义方案仍单向闪动。新日志五次均为曲线被重置后在 250ms 补写，后续保持；默认曲线接近中性所以变化不明显。关联查询每次都失败，重复注册没有被跳过。修正 ICC 默认配置子类型为 CPST_NONE，WCS 无默认记录时从实际目标 GDI 输出读取当前 ICC，按实时结果决定是否注册；诊断区分实际输出配置与旧桌面注册表缺省标签。保留有限补写和现有 AMD/监听修复，继续无登录。

| 改动 | 说明 | 文档 |
|---|---|---|
| ICC 默认查询 | 正确子类型，缺少 WCS 记录时查询目标 DC | [icc.md](./api/icc.md) |
| ICC 诊断 | 实际输出文件路径，旧注册表标签不再冒充当前配置 | [debug.md](./api/debug.md) |

验证：cargo test --lib --locked 98 通过、2 个真机测试默认忽略；显式只读 live_primary_icc_query_probe 1 通过，本机读取到系统 sRGB，重复查询同一有效配置不触发 setter。cargo check --all-targets --locked 无错误与 Rust 警告；pnpm exec tauri build --no-bundle 成功，前端及 Windows release EXE 构建完成。真实用户笔记本闪动效果待 v3 复测。
