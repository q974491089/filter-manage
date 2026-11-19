【文档已完成同步更新】2026-11-20 — 登录安全生命周期已迁回，云同步一期的手动方案/全部有效 ICC 备份、去重/持有证明、revision 冲突及本地合并恢复完成开发；客户端/Go/Worker 本地测试与跨组件联调通过。cloud-sync/client-auth/config/share 契约和 README 已同步，未部署真实云端服务或发布安装包。

【文档已完成同步更新】2026-08-02 — 保存流程重构（更新方案/另存为/保存方案三态 + 当前方案不可删除 + 另存为禁重名）与公告 Markdown 外链（AnnouncementMarkdown + plugin-opener）已随 v0.4.0 迭代记录补登记；.docs/README.md 已同步，领域语言见 CONTEXT.md

【文档已完成同步更新】2026-08-01 — Announcement 新增 category 字段（announcement/notification），铃铛面板拆「公告 / 通知」Tab + 各 Tab 独立未读徽标；缺省/未知值归「公告」；.docs/api/announcements.md、README 已同步

【文档已完成同步更新】2026-07-24 — 新增 RGB 增益 set_nvidia_rgb_gain 与 ColorConfig.rgb_r/g/b；前端显示色彩调整 + 调节方式 NVIDIA/卓伟/AOC 换算；.docs/api/nvidia.md、config.md、README 已同步

【文档已完成同步更新】2026-05-24 — v0.2.6 集成 tauri-plugin-opener 插件、补全 updater/process/opener 权限；CHANGELOG 与 docs/README 已同步追加 v0.2.6 条目

【文档已完成同步更新】2026-05-28 — 新增系统托盘常驻、全局快捷键绑定方案、开机自启功能（后端部分）

【文档已完成同步更新】2026-05-31 — 修复托盘菜单运行时不刷新（移除 tauri.conf.json 重复 trayIcon 配置 + 托盘改用 with_id("main")）与 list_configs 误列 __settings__ 两个问题；docs/api/config.md 与 docs/README.md 已同步

【文档已完成同步更新】2026-05-31 — 新增 pause_shortcuts/resume_shortcuts 命令，修复录制已绑定快捷键无反应问题（前端待接入）；docs/api/config.md、docs/README.md、docs/handoff/shortcut-recording-pause-frontend.md 已同步

【文档已完成同步更新】2026-05-31 — 托盘新增双击打开主窗口 + 「恢复默认」菜单项（tray.rs，无新命令）；docs/README.md 迭代记录已同步

【文档已完成同步更新】2026-05-31 — 修复点击关闭无弹窗：AppSettings 新增 close_prompted，未选择过关闭行为时仅 prevent_close 交前端弹窗（前端待接入）；docs/api/config.md、docs/README.md、docs/handoff/close-prompt-frontend.md 已同步

【文档已完成同步更新】2026-05-31 — 修复托盘/快捷键应用方案时 ICC 不生效（改为直接同步调用 icc::apply_icc_profile，不再 block_on async）；docs/README.md 迭代记录已同步（无新命令/无接口变更）

【文档已完成同步更新】2026-05-31 — 修复快捷键「恢复默认」不重置 ICC：apply_color_config 改为 ICC先/NVIDIA后、icc 为 null 时恢复 sRGB（新增同步 icc::restore_default_icc）；docs/README.md 已同步（无接口变更）

【文档已完成同步更新】2026-05-31 — 修复孤儿清理误删 __default__ 绑定 + 新增 config-applied 事件通知前端同步 UI（前端待接入）；docs/README.md、docs/handoff/config-applied-event-frontend.md 已同步

【文档已完成同步更新】2026-06-01 — 快捷键切换方案时发送 Windows 系统通知（tauri-plugin-notification）；docs/README.md 已同步

【文档已完成同步更新】2026-06-01 — 改用 windows crate WinRT API 直接发 Toast 通知并设 tag，实现连续切换时新通知顶替旧通知（移除 tauri-plugin-notification）

【文档已完成同步更新】2026-06-01 — 修复连续切换时第二条通知不弹出：改为每次用递增 tag + 发前先 Remove 上一条，确保每次都弹出且不堆叠

【文档已完成同步更新】2026-06-01 — AppSettings 新增 shortcut_notification 字段（通知开关，默认 true）；交接文档 docs/handoff/shortcut-notification-toggle-frontend.md 已创建
【文档已完成同步更新】2026-06-02 — 新增 rename_config 命令（原子重命名配置预设）
【文档已完成同步更新】2026-06-02 — 配置存储重构为单文件 profiles.json，兼容旧格式迁移
【文档已完成同步更新】2026-06-02 — 合并 profiles.json + __settings__.json 为单文件 app.json
【文档已完成同步更新】2026-06-07 — 发布流程新增 AList 云盘自动上传步骤（CI 构建后自动同步 exe 到夸克/阿里云盘），docs/guide/install.md 新增下载渠道表格
【文档已完成同步更新】2026-06-09 — 新增进程监听自动切换方案功能（process_watcher 模块：ProcessRule + 7 个 Tauri 命令 + 后台轮询线程）；docs/api/process_watcher.md、docs/README.md、docs/handoff/process-watcher-frontend.md 已同步
【文档已完成同步更新】2026-06-10 — 进程监听重构为 WMI 事件驱动（windows crate 原生 IWbemObjectSink + ExecNotificationQueryAsync）+ 管理员权限（build.rs requireAdministrator）+ 按规则定向订阅 + windows-core 依赖 + WatcherStatus 新增 subscribed_processes 字段；docs/api/process_watcher.md、docs/handoff/process-watcher-frontend.md、docs/README.md 已同步
【文档已完成同步更新】2026-06-10 — 修复 list_running_processes 中文进程名乱码（ANSI→Unicode API：Process32FirstW / PROCESSENTRY32W + from_utf16_lossy）；docs/api/process_watcher.md、docs/README.md 已同步
【文档已完成同步更新】2026-06-11 — ColorConfig 新增 icon: Option<String> 字段（Material Icon 名称，旧配置兼容）；docs/api/config.md、docs/README.md 已同步
【文档已完成同步更新】2026-06-11 — list_configs 返回类型由 Vec<String> 改为 Vec<ColorConfig>（前端一次调用获取全部配置含 icon）；docs/api/config.md、docs/README.md、docs/handoff/icon-field-frontend.md 已同步
【文档已完成同步更新】2026-06-11 — get_running_processes 新增进程图标（RunningProcess.icon，ExtractIconExW + GDI + PNG base64，同名进程去重缓存）；docs/api/process_watcher.md、docs/README.md、docs/handoff/process-watcher-frontend.md 已同步
【文档已完成同步更新】2026-10-23 — 新增 ICC vcgt 软件模拟截图命令与投稿效果图生成入口；已同步 .docs/api/icc.md 与 .docs/README.md
【文档已完成同步更新】2026-10-23 — ICC 效果图命令扩展当前色彩参数模拟；首屏相机入口、大图缩放预览与投稿封面复用已完成；.docs/api/icc.md 与 .docs/README.md 已同步
【文档已完成同步更新】2026-10-23 — 模拟效果图持久化保存至应用数据目录，预览弹窗显示保存路径并可打开目录；API 文档与迭代记录已同步
【文档已完成同步更新】2026-10-29 — 远程功能开关（feature flags）三端联动：服务端 filter-manage-api 新增 internal/features 模块（公开 GET /api/feature-flags + 管理端 CRUD），后台 filter-manage-admin 新增仪表盘首页管控开关，客户端新增 get_feature_flags 命令（双域名竞速 + 本地缓存 + fail-open 降级）并在 ProfileList gate「从 ICC 市场导入」入口；.docs/api/feature-flags.md 与 .docs/README.md 已同步
【文档已完成同步更新】2026-10-29 — 新增接口环境切换（server_env 模块）：cfg!(debug_assertions) 判定开发构建，设置页新增「开发设置」区块可动态切换线上/预发（AppSettings.api_env 持久化，正式版强制忽略）；update_api_hosts()/market_api_base() 统一供 updater/announcements/features/icc 使用，前端 serverEnv.ts + market.ts/submissions.ts 跟随；get_runtime_env/set_api_env 两命令；.docs/api/config.md、.docs/README.md 已同步
【文档已完成同步更新】2026-10-29 — 功能开关支持父子层级（parent_key，只一层）：父项关闭级联下发子项 false；首批子项 icc_market_upload（客户端「我要提供」/「我的提交」）与 icc_market_review（管理端「提交审核」页签）；后台仪表盘分组展示 + 添加子项；服务端 3 个单测覆盖级联与校验；.docs/api/feature-flags.md、.docs/README.md 已同步
【文档已完成同步更新】2026-10-29 — 新增方案分享链接（替代 ICC 市场本轮定位）：服务端 internal/share（icc_shares 表 + 5 公开端点 + 2 管理端点，sha 不唯一允许一文件多分享）；后台 /s/:slug 公开落地页 + 分享管理页；客户端 read_icc_file / import_shared_icc / copy_text 三命令 + 方案卡片分享按钮 + 分享/导入弹窗 + plan_share 开关；.docs/api/share.md、.docs/prd/2026-10-29-plan-share.md、.docs/README.md 已同步
【文档已完成同步更新】2026-11-01 — 功能开关改两段式加载 + fail-closed 降级：get_feature_flags 拆为 get_cached_feature_flags（缓存先渲染首屏）与 fetch_feature_flags（仅网络，失败返回 Err），前端拉取失败清空 flags 隐藏全部受控入口（即使缓存为 true）；缓存记录 env 按接口环境隔离；isFeatureEnabled 规则改为仅显式 true 展示；.docs/api/feature-flags.md 已同步
【文档已完成同步更新】2026-11-07 — 监听方案颜色恢复（计划 .docs/plans/2026-11-06-process-color-recovery.md）：新增 color_recovery.rs 纯策略与 foreground_watch.rs 前台监听；nvidia.rs 全局颜色写门闩（外部写入递增代号、成功写入缓存最终 LUT）；process_watcher.rs 恢复调度（120 秒窗口/3 次写入预算/所有权校验）+ WM_DISPLAYCHANGE 独立颜色环境信号；pw_log 双写调试记录、verify_ramp 文案改「即时回读一致/不一致」、环境快照补显示模式摘要；前端接口无变化。已同步 .docs/api/nvidia.md、.docs/api/process_watcher.md、.docs/api/debug.md、.docs/README.md（开发中块）

【文档已完成同步更新】2026-11-06 — 方案分辨率兼容处理（计划 .docs/plans/2026-11-06-preset-resolution-compatibility.md）：新增 apply_preset_resolution 命令与 PresetResolutionResult 结构化结果（不支持时 skipped_unsupported 保留当前模式继续配色，不再整单报错）；还原点事务改「首次切换成功才提交、失败不污染、恢复失败可重试」；托盘/快捷键/进程监听共用兼容 helper；前端部分成功提示（role=status）+ 分辨率保存范围开关（includeResolution 进脏判断，隐藏时不清空已有方案 resolution）。已同步 .docs/api/icc.md、.docs/api/config.md、.docs/README.md、.docs/handoff/preset-resolution-frontend.md

【文档已完成同步更新】2026-11-14 — 无登录分支已提取 NVIDIA ICC 后端、监听颜色恢复后续修复与 AMD 活动监视器 PnP 识别修复；.docs/api/icc.md、amd.md、README 已同步，最终验证由整合执行。

【文档已完成同步更新】2026-11-14 — 修正无 VCGT ICC 的系统校准开关切换，改为保留滑块参数的同步写入；新增当前调试会话与颜色代号限定的手动方案延迟回读；旧高级颜色位区分说明已同步到 ICC/debug API 与迭代记录。

【文档已完成同步更新】2026-11-15 — 手动方案 ICC 关联按需更新、去除中间曲线和 DVC 复位、两次有限偏差补写；.docs/api/icc.md、debug.md、README 已同步，登录不在本分支。

【文档已完成同步更新】2026-11-15 — ICC 默认组合修正为 CPST_NONE，WCS 缺少记录时读取目标 GDI 输出配置以跳过重复注册；环境快照区分实际输出和旧注册表标签，相关 API 与迭代记录已同步。
