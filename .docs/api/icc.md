# ICC 与显示器颜色后端

## 颜色后端命令

- `get_display_color_status({ deviceId?: string })`：只读查询目标显示器能力、HDR、驱动、活动后端与失败原因，返回 `DisplayColorStatus`。
- `set_display_color_backend({ deviceId: string, backend: "standard" | "nvidia" })`：在颜色写门闩内切换，返回更新后的 `DisplayColorStatus`。
- `apply_display_color_config({ deviceId?: string, config: ColorConfig })`：统一应用分辨率和颜色，返回 `{ status, resolution, warnings }`；不支持的分辨率保留当前模式，颜色继续应用。
- `open_display_device_manager()`：打开 Windows 设备管理器，供用户检查监视器设备状态。

状态字段：`device_id`、`stable_key`、`monitor_state`、`gpu_vendor`、`hdr_enabled`、`preferred_backend`、`active_backend`、`nvidia_support`、`reason`、`warnings`。

标准模式保持 WCS/GDI；NVIDIA 模式读取同一 ICC 的 VCGT 并经驱动私有输出曲线写入。偏好只保存在本机输出身份下，不进入方案或分享数据。驱动接口成功仅表示写入成功，不能证明屏幕实际效果。实验路径要求当前环境的新鲜远程 `nvidia_color_backend` 开关授权，缓存和过期响应不能授权；失败关闭路径恢复标准后端。

## ICC 校验与失败回滚

读取 ICC 时校验文件头、声明长度与标签边界，区分缺少 VCGT 和损坏 VCGT。解析限制在标签声明范围内。标准写入失败还原本机曲线基底；NVIDIA 切换、默认恢复与启动清理以实际输出身份及完整曲线所有权为条件。

## 显示器枚举

`enumerate_display_monitors` 在活动适配器下继续枚举监视器子设备，选择带 `DISPLAY_DEVICE_ACTIVE` 标记的 PnP 身份；旧的未启用子设备不会被当作当前屏幕。没有活动身份则留空，不回退到历史屏幕。

## 自动监听颜色恢复

游戏启动、显示模式变化与切回前台触发有限恢复，保持每次激活的总写入预算及冷却；检查窗口过期后保留所有权供事件重新打开窗口。手动调整使代号失效，旧任务不能复活。NVIDIA 模式按驱动曲线处理，避免用 GDI 回读误判；标准模式继续回读并在偏差超过容差时恢复。

**更新于**：2026-11-14 — 无登录分支提取现有颜色后端、监听后续修复与 AMD 活动显示器识别修复。

## 启动默认颜色恢复（2026-11-19）

普通启动及开机自启在旧配置迁移完成后、启动进程监听前，调用 `tray::apply_default_config_from("startup")`，将已保存的 `__default__` 应用到主显示器；无保存值时使用现有系统 sRGB 与中性颜色参数的回退路径。启动界面读取默认参数与实际颜色恢复因此对齐，避免 Windows 持久 ICC 关联或驱动颜色状态遗留游戏配色。

恢复完成后才注册托盘/快捷键并启动 watcher 的 WMI 订阅与一次性 reconcile；已有游戏仍按当前启用规则应用方案，启动期间的手动切换也不会被稍晚的默认恢复覆盖。默认恢复失败记录 `[startup] Failed to restore default colors: ...`，仍启动监听，保留后续游戏事件处理。无新命令或前端字段，颜色写入沿用现有门闩与代号失效机制。

**验证与发布**：2026-11-19 用户安装测试包后确认原问题修复，已随 v0.6.3 正式发布；3 个启动回归测试通过，完整 Rust 测试 104 通过、2 项硬件探针默认忽略。

## 无 VCGT 的系统 ICC（2026-11-14）

应用不含 VCGT 的 sRGB/其他 ICC 时，不再调用 WcsSetCalibrationManagementState 修改系统校准管理开关。2026-11-15 起，WCS 关联改为查询当前有效配置后按需更新。清空当前输出的 ICC 曲线基底后，通过现有颜色写门闩与合成 renderer 同步写入已有滑块参数，写入失败恢复之前的逻辑基底。无 VCGT 不等于整个方案无效；方案仍包含亮度、对比度、Gamma、RGB 与 DVC。

手动方案统一应用成功后，在调试会话中对标准后端安排约 250ms/1000ms 的只读回读，详见 [debug.md](./debug.md)。数字振动已处理后才建立快照；后续手动操作使旧回读任务停止。

## 方案切换短时重置修正（2026-11-15）

标准后端的方案应用先准备 ICC 关联和曲线基底，再设置目标 DVC，最后一次性写入方案最终 LUT。准备阶段不写旧滑块曲线、不把 DVC 中途复位至 50；无显式 ICC 时仍选择系统 sRGB，最终基底为线性。手动应用 ICC、恢复默认的直接写入语义继续保留。

每次应用从实际输出的 PnP 身份查询 WcsGetUsePerUserProfiles，再按当前有效作用域查询 WcsGetDefaultColorProfileSize/WcsGetDefaultColorProfile；返回缓冲大小按字节处理。当前有效配置与目标文件名相同（忽略大小写，支持完整路径）时跳过 InstallColorProfileW 及三个 WCS setters。配置不同则关联目标；查询失败仍尝试原有设置流程，所有设置失败写入调试日志和颜色状态 warnings，不影响后续曲线应用。使用实时查询，不依赖进程内缓存。

手动 apply_display_color_config 成功后，标准后端安排约 250ms、750ms 的两次短时回读，仅最大高字节偏差大于 2 时补写已经缓存的最终曲线，至多补写两次。读取失败停止，不重复 ICC、DVC、分辨率。独立于调试模式；每次读写持颜色门闩，要求操作代号未变化、同一稳定输出身份、监视器启用、身份无歧义、HDR 明确关闭、实际后端仍是 standard。读取之后再复核代号；任何新手动操作立即使旧任务失效。自动监听继续使用现有恢复调度。

调试日志分类 preset-settle 记录曲线保持或补写；verify-delayed 仍为独立只读诊断。日志捕获到的用户问题为最终曲线在约 250ms 内被重置，重复 WCS 关联和驱动重新配置是重点怀疑对象，实际重置者尚不能据此确定。

## ICC 默认记录查询兼容与闪动排查（2026-11-15，v3 测试）

01:36 的用户日志五次自定义方案均在约 250ms 检测到高字节偏差 42，补写后 750/1000ms 保持；默认方案偏差仅 1、无需补写。用户确认能持续应用但单向闪动，与自定义曲线被重置后补写的过程相吻合。每次 WCS 当前关联查询都报 ERROR_FILE_NOT_FOUND，v2 的重复关联跳过路径未在该环境生效。

修正设备默认 ICC 的查询/设置组合为 CPT_ICC + CPST_NONE（此前沿用的 CPST_PERCEPTUAL 属于 GMMP 渲染意图）。当 WCS 记录不存在或查询不可用时，从目标 GDI 输出创建新的 DC，使用 GetICMProfileW 读取当前输出配置，再比较是否需要注册。没有显式 WCS 默认记录不等于显示器没有有效 ICC；当前系统隐式 sRGB 与目标同名时也应跳过注册。若两种查询均失败，保留原有设置流程并记录两条失败原因；不猜测配置、不用进程缓存。

GetICMProfileW 使用实际字符缓冲，避免部分 Windows 上 NULL 大小探针返回 FALSE/122 的兼容问题；缓冲不足且 API 给出有效长度时最多扩容一次，上限 32768 个 UTF-16 字符。每次均释放 DC。设备目标来自本次应用的显示器，不回退到主屏。短时两次有限补写及所有代号/身份检查继续保留。

微软文档：[有效类型/子类型组合](https://learn.microsoft.com/en-us/windows/win32/api/icm/ne-icm-colorprofilesubtype)、[GetICMProfileW 当前输出配置](https://learn.microsoft.com/en-us/windows/win32/api/wingdi/nf-wingdi-geticmprofilew)。本机只读探针确认：WCS 无显式默认记录时返回文件不存在，GDI 仍能读到系统 sRGB。真实笔记本的闪动是否消失仍待 v3 复测，尚不能据此确定最终重置者。

## 最终用户验证（2026-11-15，13:56 报告）

v3 用户确认方案应用与单向闪动已恢复正常。13 次方案点击，14 次跳过同一 ICC 关联，0 次关联更新；24 次保持检查未出现补写，21 次延迟回读及 162 次即时回读最大偏差均为 0，5 个过期诊断任务按代号取消，0 次颜色操作错误。WCS 缺少显式默认记录时，目标 GDI 输出查询得到系统 sRGB，按同名关联跳过重复设置。该报告覆盖标准后端问题复测，不据此认定操作系统/驱动的最终曲线写入者。


## ICC 快捷删除（2026-12-04）

- `get_icc_profiles()` 返回项新增 `is_protected: bool` 字段，标记 Windows 系统内置默认配置（`sRGB Color Space Profile.icm`、`sRGB IEC61966-2.1.icc`、`RSWOP.icm`）。
- `delete_icc_profile({ profileName: string })`：严格校验单一合法文件名与 `.icc`/`.icm` 扩展名，禁止删除系统内置保护文件、目录或符号链接；按 `store -> icc` 锁序串行删除系统目录中的目标文件，并自动清除引用该 ICC 的本地方案（含 `__default__`）中的 `icc_profile` 字段，返回 `{ deleted_name, detached_presets }` 并触发自动云同步通知。
- 前端 `ProfileList` 为非系统、非当前激活的 ICC 卡片提供悬停删除按钮及确认弹窗，若存在本地方案引用该 ICC 则在弹窗内明确列出受影响方案名称，删除后自动刷新 ICC 与方案列表。

## 方案广场 ICC 命令（2026-12-06）

- 新增 `import_market_plan_icc({ planId: string, fileName: string }) -> Result<String, String>`：检查 `plan_market` 原生门控并校验 `planId`（1–64 位 ASCII 字母数字/`-`/`_`），从 `{market_api_base}/api/market/plans/{planId}/icc` 下载（≤2 MB，流式上限保护）、校验 `acsp` 魔数与声明长度，经 `install_icc_bytes` 落盘系统色彩目录（同内容去重、同名自动加序号并触发 `cloud_sync::notify_local_change()`），返回最终文件名。
- 新增 `fetch_market_plan_icc_base64({ planId: string }) -> Result<String, String>`：同源校验并下载方案 ICC 字节，返回标准 Base64 供详情页 `render_builtin_icc_preview` 模拟效果，不写入磁盘。
- 移除废弃命令 `import_market_icc`（旧纯 ICC 市场已由方案广场替代）；既有 `import_shared_icc` 保持不变。详见 [plan-market.md](./plan-market.md)。

## Windows 11 ACM/HDR 下 WCS 默认 ICC 关联与多屏回弹修复（2026-12-07）

- **根因**：Windows 11 24H2 开启自动色彩管理（ACM，`activeColorMode == 1`）或 HDR（`activeColorMode == 2`）时，`mscms.dll` 对 `WcsGetDefaultColorProfile(..., CPT_ICC, CPST_NONE)` 直接返回 `ERROR_FILE_NOT_FOUND`（2）；此前 `query_profile_association` 回退到 GDI `GetICMProfileW`，而 ACM 下 `GetICMProfileW` 始终返回虚拟化的 `sRGB Color Space Profile.icm`，导致恢复默认 sRGB 时误判为「已关联相同配置」并跳过 `WcsSetDefaultColorProfile`。结果上次应用的自定义 ICC 永久滞留为主屏 WCS 默认项，开机登录与开关副屏触发 Windows Calibration Loader / DWM 重载时将主屏回弹为旧 ICC，而未关联自定义配置的新副屏正常加载 sRGB。此外 HDR 下 `CPST_NONE` 写入会被路由至 `ICMProfileAC` 而非标准 `ICMProfile`。
- **WCS 子类型查询与写入修正（`src-tauri/src/icc.rs`）**：新增 `DisplayProfileSubtype`（`StandardDisplayColorMode` 对应 `CPST_STANDARD_DISPLAY_COLOR_MODE = 7`、`None` 对应 `CPST_NONE = 4`）、`try_display_profile_subtypes` 与 `query_wcs_default_subtype`。`query_profile_association` 在 `WcsGetUsePerUserProfiles` 失败时直接报错不再盲目回退 GDI；查询与 `WcsSetDefaultColorProfile` 均优先使用 `CPST_STANDARD_DISPLAY_COLOR_MODE`，仅在旧系统不支持时回退 `CPST_NONE`，且仅当两种子类型均确认无显式 WCS 默认记录时才回退 `GetICMProfileW`。`apply_icc_profile_standard` 统一复用同一解析后的目标显示器 `target`。
- **启动/托盘短时回读与多屏 UI 绑定（`src-tauri/src/tray.rs`、`src-tauri/src/color_backend.rs`、`src/App.tsx`）**：将 `color_backend::schedule_preset_settle` 调整为 `pub(crate)`，在 `tray::apply_color_config_locked_with_source` 的非进程监听（`startup`/`tray`/`shortcut`/`debug`）标准后端应用后补充 250ms/750ms 有界回读补写，覆盖 WCS 变更后异步 Calibration Loader 覆盖；前端 `monitors-changed` 通过 `selectedMonitorPnpRef` 优先按 `pnp_id` 追踪物理显示器，避免热插拔重编号 `\\.\DISPLAY1`/`\\.\DISPLAY2` 导致选中漂移。
- **验证**：`cargo check --all-targets --locked` 零警告、`cargo test --lib --locked -- --test-threads=1`（220 通过、2 忽略，含 ACM 关联跳过回归与子类型回退单测）、`live_primary_icc_query_probe` 在 Windows 11 24H2 ACM 主屏直接返回 WCS 默认裸文件名并实测将 `sRGB Color Space Profile.icm` 写回注册表 `ICMProfile` 末尾活动默认位；前端 `tsc --noEmit` 与 `node --test src/lib/*.test.mjs`（143/143）全过。无 IPC 接口或配置字段变更。

## 分辨率安全切换、模式过滤与 15 秒自动回滚（2026-12-12）

- **根因**：此前 `set_display_mode_unlocked` 从零手拼仅含宽/高/刷新率的 `DEVMODEW`（遗漏 `dmBitsPerPel`、`dmDisplayFlags`、`dmDisplayFixedOutput` 等驱动字段），枚举上限硬编码 1024 且未过滤隔行（`DM_INTERLACED`）/灰度/低色深模式，缺省刷新率时盲选最高值；同时切换直接携带 `CDS_UPDATEREGISTRY` 立即写入注册表且无倒计时回滚保护，AMD 驱动切换异常模式花屏后重启仍加载注册表坏模式。
- **模式枚举与 `DEVMODEW` 复用（`src-tauri/src/icc.rs`）**：
  - `get_display_modes` 与切换选择统一提升上限至 `8192`，剔除 `DM_INTERLACED` / `DM_GRAYSCALE`、非匹配色深与旋转方向不一致条目。
  - 缺省刷新率择优改为「精确命中当前 Hz → 不超过当前 Hz 的最高值 → 全部偏高时取最接近的最低值」，不再盲目跳升超频/带宽临界刷新率。
  - 切换时直接复用 `EnumDisplaySettingsExW` 返回的完整 `DEVMODEW`（优先匹配当前 `dmDisplayFixedOutput`，其次 `DMDFO_DEFAULT`，清零 `dmDriverExtra` 并剥离 `DM_POSITION`）。
- **两段式动态切换与 15 秒后端看门狗**：
  - 任何分辨率切换（手动、UI 方案、托盘/快捷键/进程监听）均先以 `dwFlags = 0` 动态生效，绝不在未确认前写入 `CDS_UPDATEREGISTRY`；方案路径切换后增加 `250ms` 稳定缓冲（`RESOLUTION_SETTLE_DELAY`）再写 ICC / Gamma LUT / ADLX。
  - 新增后台看门狗线程（`init_resolution_guard` / `shutdown_resolution_guard`）：前台切换后立即挂接 15 秒超时自动还原原始 `DEVMODEW` 并恢复 `RESOLUTION_UNDO`，应用退出时若仍有未确认切换也立即还原；连续未确认切换保留最初已确认模式作为回滚基线。
  - 仅手动切换（`apply_config_resolution` / `set_display_mode`）在用户明确确认后以 `CDS_UPDATEREGISTRY` 持久化；方案切换（`apply_display_color_config` / `apply_preset_resolution` / 后台路径）确认后也保持仅本次会话生效，不改写系统默认分辨率。
- **新增/更新命令与事件**：
  - `apply_config_resolution` / `set_display_mode` / `apply_preset_resolution` 改为 `async` + `spawn_blocking`（不再阻塞主消息线程）；前两者返回 `Option<PendingResolutionConfirmation>`。
  - 新增 `get_pending_resolution_confirmation() -> Option<PendingResolutionConfirmation>`（前端挂载补同步，防事件竞态）。
  - 新增 `confirm_resolution_change({ token: number }) -> Result<bool, String>` 与 `revert_resolution_change({ token: number }) -> Result<bool, String>`。
  - 新增事件 `resolution-confirmation-changed`（payload：`pending` / `confirmed` / `reverted_manual` / `reverted_timeout` / `cleared`）；前端 `ResolutionConfirmModal` 展示倒计时并默认聚焦「立即还原」且绑定 `Esc` 立即还原，防止盲操作误确认。
- **验证**：`cargo check --all-targets --locked` 零警告、`cargo test --lib --locked -- --test-threads=1`（225 通过、2 忽略，含新增 5 项 `DEVMODEW` 布局/过滤/刷新率/守卫状态机单测）、前端 `npx tsc --noEmit`、`node --test src/lib/*.test.mjs`（149/149）与 `npm run build` 全部通过。
