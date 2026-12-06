# Feature Flags — 客户端功能开关

> 服务端模块：filter-manage-api `server-go/internal/features`（主 API :9877）
> 后台页面：filter-manage-admin `/dashboard`（仪表盘 → 客户端功能管控）
> 客户端：`src-tauri/src/features.rs`（拉取/缓存/降级） + `src/lib/featureFlags.ts` + `src/hooks/useFeatureFlags.ts`

后台在仪表盘维护功能开关，客户端启动时拉取一次配置，决定显示哪些入口（首个受控入口：ICC 市场）。未来新增受控入口（公告中心等）只需：后台加一行开关 → 客户端注册对应 key。

## 数据模型（PostgreSQL `feature_flags`）

### 方案广场开关（2026-12-06，`feature/plan-market`）

新增顶层父开关 `plan_market`（方案广场浏览/导入/互动与顶栏「调色 / 方案广场」视图切换）和其子开关 `plan_market_publish`（用户发布/编辑/删除与广场独立上传令牌），服务端 `defaultFlags` seed 均为 `false`。
- **双层硬门控**：客户端（`src-tauri/src/features.rs` 的 `PlanMarketGate` + `src/lib/featureFlags.ts`）在开发与正式构建均采用严格 fail-closed 语义；服务端 Go `cmd/market`（`internal/api/market_features.go`）在开关关闭时对对应 `/api/market/plans*` 路由返回 `503 feature_disabled`。
- **两步灰度**：可先开 `plan_market = true` 仅开放官方精选浏览与导入，待种子内容到位后再开 `plan_market_publish = true` 开放社区用户发布。
- **废弃旧开关**：旧纯 ICC 市场开关 `icc_market`、`icc_market_upload`、`icc_market_review` 已从服务端默认 seed 与客户端常量中移除（老部署环境由运营在后台仪表盘删除）。详情契约见 [plan-market.md](./plan-market.md)。

### 登录与云备份入口（2026-11-20，开发分支）

新增顶层 `client_login` 和其子项 `cloud_sync`，服务端 seed 均为 false，重复启动不覆盖已配置值。正式客户端只有对应开关显式 true 才展示；`cloud_sync` 还要求登录入口开启。开发构建提供本地测试入口，仍需真实认证才能访问同步 API。该例外不影响已有 NVIDIA 驱动实验的严格授权门控。

新服务和私有桶部署验证前保留关闭；仅开入口不会创建 R2 桶或使同步端点上线。客户端云备份网络与会话保管均在 Rust，公开 IPC 只返回摘要；开关控制入口，服务端仍独立校验账号权限。

### NVIDIA 专用调色实验开关（2026-11-08）

`nvidia_color_backend` 为独立顶层开关，服务端 seed 默认 `false`，不修改已有行。
它控制客户端 B 模式入口及后端执行资格；仅当前接口环境的新鲜远程响应可以授权，
缓存、缺省 key、服务不可达或空响应均不授权。旧请求和跨环境响应不得重新开启该 gate。
客户端开启不等于驱动可用，仍需逐屏检查 NVIDIA 输出、SDR、设备映射、私有接口与
无法完整备份的活动 CSC。当前真实游戏验证未完成，默认保持关闭；本次不自动部署。
服务端变更位于 filter-manage-api 的 `server-go/internal/features/repo.go`，预发与线上各自
seed 至独立数据库；复用现有 GET /api/feature-flags 和 CORS，无新增网络接口。

**新增于**：2026-11-08

`EnsureSchema` 启动幂等建表，无需独立迁移；同时 seed 默认开关（`ON CONFLICT DO NOTHING`）：`icc_market` 及其子项 `icc_market_upload`、`icc_market_review`。

| 列 | 类型 | 说明 |
|----|------|------|
| key | text PK | 开关标识，`^[a-z][a-z0-9_]{1,63}$`，如 `icc_market` |
| parent_key | text | 父级 key，空串 = 顶层入口；**只支持一层嵌套** |
| label | text | 后台展示名（≤100 字） |
| description | text | 后台备注（≤500 字） |
| enabled | boolean | 开/关（自身值） |
| sort_order | int | 同层排序（0-10000，小者靠前） |
| created_at / updated_at | timestamptz | |

### 父子层级语义

- 子项只影响自己；父项关闭时**级联生效**：公开快照里父项的所有子项都会下发 `false`（即使子项自身仍为 `true`）。
- 层级只有一层：父项本身必须是顶层（`parent_key` 为空）；已有子项的开关不能被改挂到别的父项下。
- 删除父项前必须先删除其子项（服务端返回 400）。
- 客户端不需要理解层级，仍按扁平 `flags[key] === true` 判断。

## 公开端点（客户端）

### `GET /api/feature-flags`

无需鉴权，CORS 走 publicConfiguration（GET/HEAD/OPTIONS，通配）。返回**全部**开关（含禁用项），值为**级联后的有效值**：

```json
{
  "version": 1769688000000,
  "updatedAt": "2026-01-29T12:00:00Z",
  "flags": {
    "icc_market": true,
    "icc_market_upload": false,
    "icc_market_review": true
  }
}
```

- `version`：全表 `MAX(updated_at)` 的 epoch 毫秒（表空为 0），客户端用于区分配置代次。
- 客户端对未知 key 一律忽略 → 向前兼容；老客户端不认识新 key，行为不变。

## 管理端点（仅 ADMIN，HMAC 会话 Cookie）

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/internal/feature-flags` | 全量列表（Flag 数组，含 `parentKey`；按 parent_key 顶层在前排序） |
| POST | `/api/internal/feature-flags` | 新增。body `{key, parentKey?, label, description?, enabled?, sortOrder?}`；key 重复 / 父项不存在 / 父项本身是子项 → 400 `bad_request` |
| PATCH | `/api/internal/feature-flags/{key}` | 部分更新，body 传哪个改哪个 `{parentKey? / label? / description? / enabled? / sortOrder?}`；全空 body → 400；改成自己的子项 / 父项非法 → 400 |
| DELETE | `/api/internal/feature-flags/{key}` | 删除；有子项 → 400；不存在 → 404 |

错误格式沿用全站惯例：`{"error":"unauthorized"}`（401）、`{"error":"not_found","message":"feature flag not found"}`（404）、`{"error":"validation_failed","message":...}`（400）、5xx 为 Spring 风格 timestamp/status/error/path。

## 客户端拉取与降级（fail-closed，两段式）

`src-tauri/src/features.rs` 拆成两个命令，前端 `useFeatureFlags` 按序执行：

1. **`get_cached_feature_flags`（先，毫秒级，不发起网络）**：读缓存文件 `%APPDATA%\filter-manage\feature-flags.json` 立即渲染首屏；缓存记录了 `env` 字段，与当前接口环境不匹配视为无缓存（预发/线上互不串用）；无缓存返回空 flags，受控入口先隐藏。
2. **`fetch_feature_flags`（后）**：双域名竞速 `GET {host}/api/feature-flags`（复用 `UPDATE_API_HOSTS`，语义同公告：首个成功者赢，另一个 abort）。成功且 `flags` 非空 → 覆盖缓存（带环境标记）并按最新配置重渲染；失败或响应可疑 → 返回 Err。
3. **请求失败 → 前端清空 flags**：受控入口**全部隐藏**，即使缓存里是 true。理由：单服务端部署，开关接口挂了其他接口大概率也挂了，藏起不可用的入口是对的。

前端判断规则统一为 **`flags[key] === true`**（`src/lib/featureFlags.ts` 的 `isFeatureEnabled`）：仅显式 true 才展示；缺省、未知 key、无缓存、拉取失败一律视为关闭。切换接口环境后重跑两段式（带序号防竞态，只采纳最新一次结果）。

### 已知语义边界

- 开关只对**新版客户端**生效（旧版不认识 flag，入口照常显示）——属灰度发布语义。
- 客户端只在启动时拉取一次；改开关后需重启客户端生效。后续如需运营即时生效，可在 Rust/前端加定时或前台聚焦刷新，结构已预留。
- 删除某个开关行 ≠ 开启：删行后该 key 从下发映射中消失，客户端按「未知 key」处理（**隐藏**）；有缓存的客户端在下次成功拉取前仍按缓存值展示。
- **接口不可达 ≠ 沿用缓存展示**：fail-closed 语义下，拉取失败时受控入口一律隐藏（缓存只用于加速首屏，不用于故障兜底展示）。
- **后台自身也消费 `icc_market_review`**：管理端 ICC 市场页读取公开快照，开关关闭时隐藏「提交审核」页签（页面级，接口不做鉴权拦截——运维仍可直接调接口）。

## 现有开关清单

| key | 父级 | 作用点 |
|-----|------|--------|
| `plan_share` | — | 客户端「分享」按钮、「导入分享链接」入口、剪贴板/协议链接的自动导入 |
| `nvidia_color_backend` | — | 客户端 NVIDIA 专用调色实验入口与后端执行资格 |
| `client_login` | — | 客户端账号登录与个人中心入口；服务端 `503` 硬门控 |
| `cloud_sync` | `client_login` | 「设置 → 云同步」备份/自动同步/恢复入口；服务端 `503` 硬门控 |
| `plan_market` | — | 客户端顶栏「调色 / 方案广场」一级切换、广场浏览/导入/点赞/收藏/举报；服务端 `503` 硬门控（默认 `false`） |
| `plan_market_publish` | `plan_market` | 方案广场「发布方案」、编辑、删除与独立上传令牌；服务端 `503` 硬门控（默认 `false`） |

> 历史开关 `icc_market`、`icc_market_upload`、`icc_market_review` 已随纯 ICC 市场下线而废弃，不再写入默认 seed。

## 新增受控入口的操作清单

1. 后台仪表盘「新增功能开关」，key 如 `announcement_center`；若要挂到已有入口下，在「父级开关」里选择父项。
2. 客户端 `src/lib/featureFlags.ts` 加 key 常量。
3. 在对应 UI 组件用 `isEnabled(KEY)` 条件渲染入口。
4. 若服务端 seed 要内置该开关（新部署即出现），在 `internal/features/repo.go` 的 `defaultFlags` 补一行；已部署的线路无需迁移，手工在仪表盘新增即可。
