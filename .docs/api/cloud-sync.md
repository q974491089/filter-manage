# 登录与云同步一期契约 — 2026-11-20

实现范围：复用安全登录；手动上传方案和全部本机 ICC；按内容去重；云端整份备份版本冲突保护；本地合并恢复，保留本机默认颜色/开机自启/显示器后端。第一期不自动双向同步或物理删除对象。

## Manifest

```ts
interface SyncManifest {
  schemaVersion: 1;
  presets: ColorConfig[]; // 沿用 Rust snake_case 字段，排除 __default__
  iccFiles: { name: string; sha256: string; sizeBytes: number }[];
  processRules?: {id:string;process_name:string;config_name:string;enabled:boolean;restore_on_exit:boolean}[];
  shortcuts?: {shortcut:string;config_name:string}[];
}
interface SyncSnapshot {
  revision: number; // 初始 0；仅服务器 CAS 提交后递增
  updatedAt: string | null;
  manifest: SyncManifest | null;
}
```

ICC 文件名为安全的 .icc/.icm basename（至多 255 个 UTF-16 单元）；SHA256 为 64 位小写 hex；每文件 128..2097152 字节，至多 256 个文件/256 个方案、总唯一内容至多 128 MiB，JSON 请求/响应体至多 2 MiB。manifest 有效上限为 2032 KiB，预留 16 KiB 给请求/快照封装；不对 HTML 字符额外转义，U+2028/U+2029 按 Go 输出的额外字节保守计入。名称匹配统一 Unicode 全字符串小写（包括 dotted I 和词尾 sigma），不同于简单大小写折叠。同一 SHA 可有多个不同文件名别名；同名（忽略大小写）条目不得重复。引用 ICC 必须存在于清单；未引用的有效 ICC 仍备份。缺失/损坏/超限 ICC 在本机预览中列出，缺失引用阻止备份而不是丢弃 ICC。引用使用文件名，恢复时按实际落地名称映射。所有颜色数值必须有限且满足客户端范围。

## Market Go API

全部 `/api/market/sync*` 需要真实 Bearer 会话，账号取自服务端认证；禁止信任 body 的账号。production/staging 独立数据库。

- `GET /api/market/sync` → SyncSnapshot。
- `POST /api/market/sync/prepare` `{baseRevision,manifest}` → `{uploadId,gatewayUrl,expiresAt,actions:[{sha256,sizeBytes,action:"upload"|"prove",token,nonce?:string}]}`。检查 baseRevision，不覆盖他人/旧版本。已有该账号文件关系直接复用，不返回 action；其他已存在对象走内容持有证明而非再次上传。
- `POST /api/market/sync/commit` `{uploadId,receipts:string[]}` → SyncSnapshot。验证账号/环境/过期时间及所有 action 的签名回执，事务内再次 CAS；失败 409，成功原子更新 manifest 和文件引用。请求重放同一已提交 uploadId 幂等。
- `POST /api/market/sync/download-token` `{revision,sha256}` → `{gatewayUrl,token}`。仅该账号当前 manifest 引用内容，版本变化 409，非所属文件 404。token 不通过 JSON 用户字段控制。

错误 `{error,message}`；401 unauthorized、409 conflict、400 validation_failed、503 not_configured。功能开关 `cloud_sync`、`client_login` 默认关闭（开发构建可有明确本地入口便于测试，正式版仅显式 true）。Go schema 随 market 启动幂等创建，不能重置已有账号。

## Worker 私有 ICC

新私有桶 binding `R2_SYNC`（示例桶 filter-manage-sync-private，必须关闭公网），现有公开桶 `R2` 及分享/发布下载兼容保留。键 `icc/{sha256}.icc` 全用户去重。云同步查询优先私有桶、再查既有公开桶；已有公开 ICC 直接复用，无需复制。共用内容的个人名称、方案和账号关系始终只在数据库中。暂不执行对象 GC；market 删除仅删元数据，不直接物理删被共享/跨环境引用的文件。

所有同步 token 与回执使用现有 `base64url(JSON).base64url(HMAC-SHA256(secret,payloadB64))` 格式；claims `{sub,scope,exp,env,sha256,maxBytes,uploadId?,nonce?}`，env 限 production/staging，sha256 精确绑定对象。只通过 Authorization Bearer 传递。

- `HEAD /v1/sync/icc/{sha}`，scope `sync:stat`，仅服务端短期 token；返回 200 `X-Object-Size` 或 404。
- `POST /v1/sync/icc/{sha}`，scope `sync:upload`，raw bytes；严格 ICC 校验、token 声明精确长度、R2 sha256 校验及 If-None-Match:*；已存在同内容也返回成功。缺少 R2_SYNC 返回 503，禁止退到公开桶写私人文件。
- `POST /v1/sync/icc/{sha}/prove`，scope `sync:prove`，JSON `{proof}`，proof 为 SHA256(UTF8(nonce) || 原始 ICC 字节)；Worker 读取已有文件验证，固定比较；不能凭哈希领取他人私有内容。
- upload/prove 成功 → `{sha256,duplicate:boolean,receipt}`。receipt claims `{sub,scope:"sync:receipt",exp,env,sha256,maxBytes,uploadId}`，期限不超过原 token。
- `GET /v1/sync/icc/{sha}`，scope `sync:read`，流式返回 bytes、private/no-store，不生成公开/带 token 查询串链接。

旧匿名 `/v1/icc` 不得读取私有桶。物理同内容在个人备份用户之间只存一份；已存在公开内容可复用；未来把私有文件显式公开的生命周期独立于一期，不承诺旧公开桶已经完成私有化迁移。

## Rust IPC（前端只接安全摘要）

```ts
interface SyncPreview {
  localVersion: string;
  presetCount: number;
  iccCount: number;
  uniqueIccCount: number;
  totalBytes: number;
  warnings: string[];
  canUpload: boolean;
}
interface SyncStatus {
  revision: number;
  updatedAt: string | null;
  presetCount: number;
  iccCount: number;
}
interface SyncUploadResult extends SyncStatus { uploadedFiles:number; reusedFiles:number; }
interface SyncRestoreResult { restoredPresets:number; installedFiles:number; reusedFiles:number; warnings:string[]; }
```

- `cloud_sync_preview()` → SyncPreview；只读本机，枚举全部 ICC，计算 SHA，保留别名。
- `cloud_sync_status()` → SyncStatus；需要登录，读取云端版本。
- `cloud_sync_upload({baseRevision,expectedLocalVersion,includeAutomation:boolean})` → SyncUploadResult；native 重新扫描核对本机版本，再 prepare/actions/commit；不自动重试冲突或401。
- `cloud_sync_restore({revision,expectedLocalVersion,includeAutomation:boolean})` → SyncRestoreResult；读取并确认云端版本，先下载/验证全部文件再提交本机合并；同内容本机任意安全名称复用（排除 Default.icc 哨兵名），同名异内容另名；同名异参数方案保留两份，映射可选规则/快捷键且不覆盖本机现有绑定；失败不提交配置；恢复前保留完整本机方案及设置备份。不修改当前颜色或重写用户默认方案；自动化只保存，下次启动软件后生效。

长任务互斥；登录退出、账号切换、环境切换后旧任务不得提交本机或新账号数据。Bearer 保留 Windows 凭据管理器/Rust 内存，不返回给 JS。前端需在账号/环境/弹窗变化时丢弃旧状态。

## 验证与上线边界

- 已在本机真实 Go HTTP/独立 PostgreSQL/实际 Worker handler + 内存桶间验证邮箱密码登录、重复文件 upload/prove/commit、CAS 冲突、幂等、账号隔离及私有读取；显式 Rust 原生跨组件回归同样通过。
- 本地恢复不应用颜色；显式勾选的自动化仅持久化，恢复路径不安排监听重订或快捷键重注册，待下次启动软件生效。其他手动规则/快捷键修改的读改写共用配置事务锁，避免覆盖恢复的新规则。
- 旧公开内容仍可复用，一期不将既有公开文件批量迁入私有桶；个人新文件只能写 R2_SYNC。新的私有桶必须关闭公网域名和 r2.dev；Worker 配置 binding 不等于已创建桶。
- Go 配置使用 CLOUD_SYNC_ENV；已知生产库可默认 production，预发/测试须显式 staging；错误配置只禁用同步，不阻止原有登录/目录服务。到线上/预发的写入与部署尚未执行。
- 已提交计划保留幂等结果，过期未提交计划与无引用对象暂不清理，后续需按跨环境引用策略再实现维护任务。
