# Agent 内部文档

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
