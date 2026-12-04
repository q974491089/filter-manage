# 方案分享（Share Link）— 接口契约

> 2026-11-29：内置 `avatarId` 服务端能力随账号绑定同一镜像提升线上，旧分享行与三条公开响应检查通过。R2 素材已发布；本次没有发布官网头像展示代码或正式客户端安装包。
>
> 服务端：filter-manage-api `server-go/internal/share`（market 二进制 :9879）
> 落地页：官网 `https://filter-manage.6ya.site/s/<slug>`（EdgeOne Pages Edge Function 注入 `og:*`，公开只读）；管理台 `/s/:slug` 保留为预发与兜底
> 客户端：`src/lib/share.ts` + `src-tauri/src/icc.rs`（`read_icc_file` / `import_shared_icc`）+ `debug_recorder.rs`（`copy_text`）
> PRD：`.docs/prd/2026-10-29-plan-share.md`

分享 = 一条配色方案（色彩参数 + 分辨率 + 可选 ICC + 描述/效果图）→ 一条不可猜的 slug 链接。**匿名**：无登录，身份只有客户端本地的 `contributor_id`。

**落地页地址（v0.6.1 起）**：`shareUrl()` 线上固定输出官网域名；预发（staging）仍输出 staging admin 的 `/s/<slug>`。落地页只按路径里的 slug 取数据，域名不参与解析，因此同一 slug 在新旧域名都能打开——admin 域页面已改为「链接已失效」提示，请以官网为准。

## 数据模型（PostgreSQL `icc_shares`）

`EnsureSchema` 启动幂等建表（market 启动时执行），**`icc_sha256` 不做唯一约束**——同一 ICC 文件可挂多条不同参数的分享；R2 侧仍按内容寻址 `icc/{sha}.icc`，文件只存一份。

| 列 | 类型 | 说明 |
|----|------|------|
| id | text PK | uuid |
| slug | text UNIQUE | 16 随机字节的 base64url（22 字符），链接的唯一标识 |
| title | text | 1-200 字 |
| description | text | ≤2000 字 |
| color_params | jsonb | `{brightness, contrast, gamma, digitalVibrance, rgbR, rgbG, rgbB}` |
| resolution | text | `2560x1440` / `2560x1440@144` / 空=不携带目标模式（客户端应用时可能恢复本应用还原点） |
| icc_sha256 | text | 可空；空=纯参数分享 |
| icc_name | text | 展示用文件名，**禁止含路径分隔符** |
| size_bytes | bigint | 来自网关 HEAD，不信客户端 |
| cover_key / thumb_key | text | `icc-images/{sha}.webp` |
| contributor_id / contributor_name | text | 匿名 UUID / 可选昵称 |
| avatar_id | text NOT NULL DEFAULT '' | 可选内置头像 ID；旧分享为空；不存图片、路径或外部 URL |
| status | text | ACTIVE / REVOKED |
| import_count | bigint | 显式导入计数 |
| ip_hash | text | HMAC(IP)，仅用于日配额 |

## 公开端点（无鉴权）

| 方法 | 路径 | 说明 |
|------|------|------|
| POST | `/api/market/shares/check-icc` | body `{sha256}` → `{exists: bool}`。只回布尔，不泄露文件元数据 |
| POST | `/api/market/shares` | 创建。201 → `{item, slug, downloadUrl}` |
| GET | `/api/market/shares/{slug}` | 预览。`{item, downloadUrl}`；非 ACTIVE 与不存在同为 404 |
| GET | `/api/market/shares/{slug}/icc` | 302 到 R2 公网地址；无 ICC 时 404 |
| POST | `/api/market/shares/{slug}/import` | 导入计数 +1 → `{ok, importCount}` |

创建 body：

```json
{
  "title": "影院模式",
  "description": "适合暗室观影",
  "color": { "brightness": -10, "contrast": 12, "gamma": 2.2,
             "digitalVibrance": 65, "rgbR": 0, "rgbG": 0, "rgbB": 0 },
  "resolution": "2560x1440@144",
  "iccSha256": "<64 hex 或空>",
  "iccName": "Dell S2721D.icc",
  "coverKey": "icc-images/<sha>.webp",
  "thumbKey": "icc-images/<sha>.webp",
  "contributorId": "<uuid>",
  "contributorName": "小明",
  "avatarId": "beach-sunset"
}
```

公开详情（`item`）**不含 `contributorId`**，保留可选昵称和 `avatarId`。管理列表、创建和撤销响应也带 `avatarId`。旧客户端可省略或传空字符串；旧分享迁移后保持空字符串，接收端展示通用头像或原来的作者文字。

## 内置分享头像（2026-11-28）

分享窗口可从二次元、海滩、山水风景三组选择内置头像。登录后默认沿用本机选择的内置图；本机使用自定义图片时回退为稳定的内置风景图。分享头像仅作用于当前分享，不修改「我的信息」中的本机偏好，也不改变匿名分享的归属规则。

创建请求只发送 `avatarId`，前端明确列出序列化字段，丢弃额外的 `avatar` / `dataUrl` / `localPath` 等属性。服务端只允许空值或以下 12 个 ID，其他字符串（包括远程 URL、data URL、路径和未知编号）返回 400，不写库：

`anime-summer`、`anime-ink`、`anime-peach`、`anime-jade`、`beach-waves`、`beach-lagoon`、`beach-sunset`、`beach-harbor`、`landscape-peaks`、`landscape-pines`、`landscape-lake`、`landscape-ink`。

客户端选择器和导入预览使用打包的同版本图片；官网和预发落地页按本地白名单将编号解析为固定资源 `https://filter-manage-download.xyls.us.kg/avatars/v1/<id>.jpg`，不直接使用分享内容提供的图片 URL。未知/缺失编号和图片加载失败均可回退，不影响方案导入。

12 张公开图片与 `catalog.json`、`README.md`、两份许可文本已提前发布到 R2 `avatars/v1/`，共 16 个对象。所有对象设置 `public, max-age=31536000, immutable`，图片编号及对应内容保持稳定；后续替换内容应使用新版本前缀和新编号，避免旧分享换图。重复发布工具 `scripts/publish-builtin-avatars.py` 读取运行时 `R2_ACCOUNT_ID` / `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_BUCKET` / `R2_PUBLIC_URL`，检查目录白名单、已存在内容与公开下载 SHA-256，拒绝覆盖不同的不可变对象；可通过 `--upload-only` 与 `--verify-only` 分开上传及公网校验。不在源码或文档中保存密钥。

本地自定义图片继续只在本机，不进入分享、账户资料、R2 上传或云备份。选择器不增加素材许可说明入口，来源及许可随静态素材文件保留。

## 管理端点（仅 ADMIN / EDITOR 会话）

前缀挂在 `/api/internal/icc` 下，复用现有 openresty 规则（`/api/internal/icc → :9879`）与开发代理，无需改生产 nginx。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/api/internal/icc/shares` | 分页列表，`?status=ACTIVE|REVOKED&limit&offset` |
| POST | `/api/internal/icc/shares/{id}/revoke` | 撤销 → 链接与 ICC 下载立即 404 |

## 校验规则（服务端强制）

- `title` 1-200、`description` ≤2000、`iccName` ≤120 且不含 `/ \`、`contributorName` ≤50
- 色值范围：brightness/contrast ±200、gamma 0.1-10、digitalVibrance 0-200、RGB ±200
- `resolution` 只允许 `数字x数字[@数字]`
- `iccName` 有值则 `iccSha256` 必填；`iccSha256` 必须 64 位小写 hex
- ICC 存在性经网关 HEAD 校验（`MARKET_VERIFY_UPLOAD` 生效时），大小以存储为准
- 每 IP 每日创建上限 `SHARE_DAILY_CREATE_LIMIT`（默认 20），超限 429 `rate_limited`
- **内容过滤**：`title` / `description` / `contributorName` 在入库前过敏感词与联系方式检测（见下文「内容过滤」）

## 内容过滤

分享创建是匿名且无人工审核的，因此服务端在 `Normalize` 阶段对三个用户可见文本字段做过滤，命中即 400，不写库：

| 类别 | 来源 | 默认 |
|------|------|------|
| 色情 / 暴恐 / 涉枪涉爆 / 违禁品 | `internal/moderation/data/*.txt`（MIT 词库的裁剪版，见 `NOTICE.md`） | 开 |
| 政治人物 / 明确口号 | 同上 | 开，`MODERATION_POLITICAL=false` 可关 |
| 网址 / 邮箱 / QQ / 微信 / 手机号 | `moderation.go` 中的正则 | 开 |

匹配前会做 NFKC（全角转半角）、转小写、去掉空格与标点，所以「习 近 平」「色.情」这类简单拆字同样会命中；纯 ASCII 词条要求词边界，避免 `usb` 命中 `sb`、`smpte` 命中 `sm`。词库刻意剔除了游戏/显示器语境里的普通词（枪模、集合、刺激、警匪、调教、裸露等），并把 `集合`、`刺激` 等加入回归测试，防止误伤正常描述。

命中时返回：

```json
{ "error": "content_rejected", "field": "description", "message": "描述包含不适宜内容（…），请修改后重试" }
```

`field` ∈ `title` / `description` / `nickname`。客户端 `createShare` 把它转成 `ContentRejectedError`，分享弹窗在对应输入框下方内联提示并聚焦；其它错误仍走 toast。

投稿（`POST /api/market/submissions` 与 token 请求的昵称）复用同一套过滤器，`field` 可能是 `title` / `description` / `panel` / `tags` / `nickname`；投稿链路经 Rust 代理只透传 `message`，客户端以 toast 展示。

## 客户端流程

**分享**（方案卡片「分享」按钮 → `SharePlanModal`）

1. 读方案：`load_config(name)` 取完整参数（ConfigManager 的本地类型缺 rgb/resolution）
2. ICC 检测：`read_icc_file(name)` → 前端 sha256 → `POST check-icc`
   - `exists: true` → 直接创建分享
   - `exists: false` → 显示「上传到文件库」，**用户主动点击**才走 `getSubmissionTokens` + `uploadToGateway`
   - 本机无该文件 → 状态 `no-file`，允许分享参数但明示「ICC 不会包含」
3. 效果图：自动带入当前模拟效果图（`capture_icc_effect_preview`），可换/可移除
4. 创建成功 → `copy_text` 写入剪贴板 + 展示链接

**导入**（「导入分享链接」→ `ImportShareModal`）

1. `parseShareSlug` 接受完整 URL 或裸 slug
2. `GET /api/market/shares/{slug}` → 预览（参数/效果图/ICC 名/导入次数）；查询当前选中显示器支持模式并预检分辨率，保存前实时复检。宽高不支持/字段无效时保存 `resolution: null`，明确提示「导入不携带该分辨率；应用时若有本应用保存的还原点，会恢复原显示模式」；无分辨率摘要显示「未携带分辨率」，不承诺保持当前模式。宽高支持但刷新率不支持仍去掉 @Hz，枚举失败保留原值交给应用入口兜底（不新增服务端字段或策略）
3. 确认后：含 ICC → `import_shared_icc(slug, fileName, title)` 下载并校验 `acsp`+长度+2MB，装入系统 ICC 目录（同名同内容复用，同名异内容加序号）
4. 方案名冲突 → 自动加「（分享）」后缀，**绝不覆盖**
5. `save_config` 落盘 → `reportShareImport`（失败静默）

## 错误映射

与 market 同一套：`validation_failed`(400) / `content_rejected`(400，带 `field`) / `not_found`(404) / `rate_limited`(429) / Spring 风格 500。

## 已知边界

- 撤销只让链接失效，**已导入到别人客户端的方案不受影响**（本地副本已存在）。
- 云同步一期开发分支将目录删除改为仅移除 `icc_profiles` 元数据，保留被分享/账号/其他环境引用的 R2 内容，不自动物理 GC；已发布旧服务仍有直接删除对象的行为，需新版 market 部署后才生效。
- 落地页不发任何写请求，导入计数只在客户端显式导入时 +1，刷新页面不会虚增。
- 无人工审核（PRD 决策 #2）；防线是格式校验 + 内容寻址 + 日配额 + 可撤销。
- `plan_share` feature flag 控制客户端分享/导入入口；`icc_market` 关闭后市场入口消失但代码保留。
