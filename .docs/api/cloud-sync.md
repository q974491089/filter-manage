# 登录与云同步契约（v2 · 自动同步重构）— 2026-12-02

实现范围：复用安全登录；支持手动与自动（8 秒防抖 / 30 秒上限）同步方案、全部本机 ICC 及可选快捷键/进程规则；按 SHA-256 全用户内容去重与私有桶隔离；单入口 `push` 快慢路径（纯配置变更 1 RTT、0 Worker 请求、0 计划表写入）；云端版本乐观锁防覆盖；本机合并恢复保留默认颜色/开机自启/显示器后端。

## Manifest

```ts
interface SyncManifest {
  schemaVersion: 1;
  presets: ColorConfig[]; // 沿用 Rust snake_case 字段，排除 __default__
  iccFiles: { name: string; sha256: string; sizeBytes: number }[];
  processRules?: { id: string; process_name: string; config_name: string; enabled: boolean; restore_on_exit: boolean }[];
  shortcuts?: { shortcut: string; config_name: string }[];
}
interface SyncStatus {
  revision: number; // 初始 0；仅服务器 CAS 提交后递增
  updatedAt: string | null;
  presetCount: number;
  iccCount: number;
  shortcutCount: number;
  processRuleCount: number;
}
interface SyncSnapshot {
  revision: number;
  updatedAt: string | null;
  manifest: SyncManifest | null;
}
```

校验规则保持严格边界：ICC 为安全 `.icc`/`.icm` basename（≤255 UTF-16 单元）；SHA-256 为 64 位小写 hex；单文件 `128..2097152` 字节；至多 256 个文件 / 256 个方案；总唯一内容 ≤128 MiB；JSON 请求/响应体 ≤2 MiB；manifest 有效上限 2032 KiB（预留 16 KiB 给响应封装）。

## Market Go API（v2）

全部 `/api/market/sync*` 需要真实 Bearer 会话，账号取自服务端认证；`production`/`staging` 独立数据库，响应头固定 `Cache-Control: private, no-store` 与 `Vary: Authorization`。

- `GET /api/market/sync/status` → `SyncStatus`（约 120 字节轻摘要）。附带 `ETag: "rev-<N>"`，支持 `If-None-Match` 返回 `304 Not Modified`。用于启动/开设置轻检测与恢复终检。
- `GET /api/market/sync` → 完整 `SyncSnapshot`（仅在执行合并恢复时调用）。
- `POST /api/market/sync/push` `{ baseRevision, manifest, syncAutomation?: boolean }`（缺省 `true`）：
  - `syncAutomation == false` 时，服务端在事务内保留云端当前 snapshot 原有 `shortcuts` / `processRules`（仅自动剔除指向已被删除方案的绑定），不再静默清空云端自动化配置。
  - **快路径**（清单内所有 ICC 均已归属该账号，或无 ICC）：同一事务内原子 CAS 更新 `cloud_sync_snapshots`（文件集合未变时跳过 `cloud_sync_files` 重写），不写 `cloud_sync_upload_plans`，0 次 Worker 调用，直接返回 `{ status: "committed", snapshot }`。
  - **增量路径**（存在该账号未持有的新 ICC）：先批量查全局表 `cloud_sync_objects`（已存在直接签发 `prove`，0 次 Worker `HEAD`），仅对未知哈希以最多 6 并发调用 Worker `HEAD`；暂存短期计划并返回 `{ status: "upload_required", uploadId, gatewayUrl, expiresAt, actions }`。
- `POST /api/market/sync/commit` `{ uploadId, receipts: string[] }` → `SyncSnapshot`。验证 Worker 签发的 HMAC `sync:receipt` 回执（不再重复 `HEAD` Worker），事务内 CAS 更新 `cloud_sync_snapshots`、`cloud_sync_files`、`cloud_sync_objects` 并保存幂等回放结果。
- `POST /api/market/sync/download-tokens` `{ revision, sha256s: string[] }` → `{ gatewayUrl, tokens: Record<sha256, token> }`。单次批量签发 1..256 个 `sync:read` 令牌；版本不符返回 `409`，非当前清单引用返回 `404`。
- **限流与防滥用（2026-12-04）**：按账号滑动窗口限制 `POST /push`（默认 60 次/小时）与 `POST /download-tokens`（默认 120 次/小时），超限返回 `429 rate_limited`；每账号每环境未提交上传计划上限 `10` 条，暂存前清理过期未提交计划；后台每小时清理立即删除已过期的未提交计划，已提交计划保留 24 小时用于幂等回放。OpenResty `/api/market/` 配置 `client_max_body_size 4m;` 匹配 2 MiB 清单上限。

错误统一 `{ error, message }`：`401 unauthorized`、`409 conflict`、`400 validation_failed`、`404 not_found`、`429 rate_limited`、`503 not_configured`。

## Worker 私有 ICC

私有桶 binding `R2_SYNC`（`filter-manage-sync-private`，关闭公网），兼容读取既有公开桶 `R2`。所有同步令牌与回执采用 `base64url(JSON).base64url(HMAC-SHA256)` 仅经 `Authorization: Bearer` 传递。

- `HEAD /v1/sync/icc/{sha}`（`sync:stat`）：优先查 `R2_SYNC`，未命中再查 `R2`。
- `POST /v1/sync/icc/{sha}`（`sync:upload`）：严格 ICC 校验 + SHA-256 校验，条件写入 `R2_SYNC`（`If-None-Match: *`）；若仅存在于旧公开桶 `R2`，也会补写一份到 `R2_SYNC` 以确保私有备份免疫公开市场删除。
- `POST /v1/sync/icc/{sha}/prove`（`sync:prove`）：验证 `SHA256(UTF8(nonce) || bytes)` 持有证明；命中旧公开桶且 `R2_SYNC` 已配置时，验证通过后顺手转存一份至 `R2_SYNC`。
- `GET /v1/sync/icc/{sha}`（`sync:read`）：流式返回字节，头带 `Cache-Control: private, no-store`。

## 客户端 Rust IPC、自动同步引擎与前端入口

云同步 UI 内嵌在「设置 → 云同步」页签（[CloudSyncPanel.tsx](../../src/components/CloudSyncPanel.tsx) + [SettingsModal.tsx](../../src/components/SettingsModal.tsx)），头像菜单保留直达该页签的快捷入口，无独立弹窗。

```ts
interface SyncDivergence {
  reason: "remote_newer" | "local_changed" | "unaligned_new_device";
  localPresetCount: number;
  localIccCount: number;
  remoteRevision: number;
  remotePresetCount: number;
  remoteIccCount: number;
  remoteUpdatedAt: string | null;
}

interface AutoSyncState {
  enabled: boolean;
  includeAutomation: boolean;
  phase: "disabled" | "idle" | "pending" | "syncing" | "synced" | "paused_conflict" | "paused_invalid" | "error";
  message: string | null;
  lastSyncedRevision: number | null;
  lastSyncedAt: string | null;
  remoteUpdateAvailable: boolean;
  remoteRevision: number | null;
  divergence: SyncDivergence | null;
}
```

- `cloud_sync_preview()` → `SyncPreview`
- `cloud_sync_status()` / `cloud_sync_check_remote()` → `SyncStatus`（调用轻摘要 `/api/market/sync/status` 并与本机指纹/游标比对；发现差异时填充 `divergence`、暂停自动同步，绝不静默覆盖）
- `cloud_sync_upload({ baseRevision, expectedLocalVersion, includeAutomation })` → `SyncUploadResult`（经 `/push` 快慢路径 + 4 并发 Worker 上传/证明 + 写入游标 + 清除 `divergence`）
- `cloud_sync_restore({ revision, expectedLocalVersion, includeAutomation })` → `SyncRestoreResult`（批量 `/download-tokens` + 4 并发下载 + 轻摘要复检 + 合并落盘 + 仅保留最近 5 份 `before-cloud-restore-*.json` + 以恢复后真实本机指纹对齐游标 + 清除 `divergence`）
- `cloud_sync_get_auto_state()` → `AutoSyncState`
- `cloud_sync_set_auto_config({ enabled, includeAutomation })` → `AutoSyncState`（首次由关切开时检查云端基线，若云端 `revision > 0` 且本机与云端存在差异，返回 `alignment_required:...` 阻止空机或离线修改静默覆盖）
- **安全差异检测与主界面非阻塞通知**：登录/启动恢复会话或手动刷新状态时（5 秒内同账号自动去重），若本机与云端备份存在差异（`unaligned_new_device` / `remote_newer` / `local_changed`），暂停自动同步并推送 `divergence`，主界面右上角弹出非阻塞 [CloudSyncNotice.tsx](../../src/components/CloudSyncNotice.tsx) 卡片（展示本机 vs 云端方案与 ICC 数量）。点击「以本机为准同步」先展示二次确认防止误覆盖云端；操作受 `authOwner()` 保护并在 401 时同步清空会话，恢复结果附带提示 `warnings`。
- **Rust 防抖调度与远程开关门控**：已对齐状态下，应用内配置/ICC 写入命令成功后触发 `cloud_sync::notify_local_change()`，先校验 `features::cloud_sync_enabled()`（正式版由远程 `client_login` + `cloud_sync` 开关门控；关闭时取消所有后台任务）与当前账号独立的自动同步偏好；8 秒防抖（30 秒上限）；使用双指纹（`syncedCoreVersion` + `syncedFullVersion`）避免关闭「包含自动化规则」触发误差异；飞行中关闭自动同步仍持久化已提交游标；恢复阶段改用 `validate_manifest_core` 以便按警告跳过异常可选自动化项。
- **本地游标与账号隔离偏好**：`%APPDATA%\filter-manage\cloud-sync-cursor.json`，按 `"{env}:{account_id}"` 隔离存储 `syncedRevision`、`syncedLocalVersion`、`syncedCoreVersion`、`syncedFullVersion`、`syncedAt` 及各账号独立的 `autoSyncEnabled`、`includeAutomation`（同机切换新账号默认关闭自动同步，绝不继承前一位用户的自动同步开关）。

## 部署记录

- **2026-12-02（v2 重构全量部署）**：
  - Cloudflare Worker `filter-manage-icc-gateway` 版本 `9ce252a8-b9f0-42e8-a594-7a990dba2392`（已绑 `R2` + `R2_SYNC`，`upload`/`prove` 命中旧公开桶自动转存私有桶；116 项 Worker 测试通过）。
  - Go `filter-manage-market` 同镜像 `57c19830ce93` 已部署至预发（`cloud-sync-v2-20261202`）与线上（`cloud-sync-v2-prod-20261202`），完成 `cloud_sync_objects` 建表、预发真实 Worker + DB 端到端验证（`status`/`304`、快路径 0 plan 提交、`syncAutomation=false` 保留规则、真实 Worker 上传与批量下载、`409` 冲突与清理）以及线上前后数据行数核对与公网 `401` 验证。
