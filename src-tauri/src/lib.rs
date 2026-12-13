mod color_recovery;
mod builtin_preview;
mod color_backend;
mod nvidia_csc;
mod display_capability;
mod display_identity;
mod icc_validation;
mod config;
mod debug_recorder;
mod display_watch;
mod features;
mod foreground_watch;
mod icc;
mod nvidia;
mod process_watcher;
mod server_env;
mod shortcut;
mod tray;
mod updater;
mod announcements;
mod amd;
mod admin;
mod auth;
mod cloud_sync_files;
mod cloud_sync_model;
mod cloud_sync;

use tauri::{Emitter, Manager};

/// 冷启动时协议链接（filter-manage://...）暂存在这里，等前端挂载后经
/// get_pending_share_url 取走。用 Mutex<Option<String>> 保证只取一次。
pub struct PendingShareUrl(pub std::sync::Mutex<Option<String>>);

/// 把 filter-manage:// 协议注册到 HKCU（每用户，无需安装器参与）。
///
/// 每次启动都重写一遍：dev 指向 target 下的调试 exe、绿色版也能用协议、
/// 更新后路径变化自动纠正。写 HKCU 不需要管理员权限，但本进程本来就是
/// 管理员，更不会有问题。
fn register_share_url_protocol() -> Result<(), String> {
    use winreg::enums::HKEY_CURRENT_USER;
    use winreg::RegKey;

    let exe = std::env::current_exe()
        .map_err(|e| format!("Failed to get current exe: {e}"))?
        .to_string_lossy()
        .to_string();
    let hkcu = RegKey::predef(HKEY_CURRENT_USER);
    let (key, _) = hkcu
        .create_subkey(r"Software\Classes\filter-manage")
        .map_err(|e| format!("Failed to create protocol key: {e}"))?;
    key.set_value("", &"URL:Filter Manage Share")
        .map_err(|e| format!("Failed to set protocol name: {e}"))?;
    key.set_value("URL Protocol", &"")
        .map_err(|e| format!("Failed to set URL Protocol: {e}"))?;
    let (cmd, _) = hkcu
        .create_subkey(r"Software\Classes\filter-manage\shell\open\command")
        .map_err(|e| format!("Failed to create command key: {e}"))?;
    cmd.set_value("", &format!("\"{exe}\" \"%1\""))
        .map_err(|e| format!("Failed to set open command: {e}"))?;
    Ok(())
}

/// 从命令行参数里找协议链接（单实例转发与冷启动共用）
fn find_share_url_in_args(args: &[String]) -> Option<String> {
    args.iter()
        .find(|a| a.starts_with("filter-manage://"))
        .cloned()
}

/// 前端挂载后取走冷启动时的协议链接（取走即清空，只处理一次）
#[tauri::command]
fn get_pending_share_url(state: tauri::State<PendingShareUrl>) -> Option<String> {
    state.0.lock().unwrap().take()
}

/// 退出前的进程内清理：停进程监听线程、卸载前台 hook（同线程）、还原 AMD 状态、
/// 释放托盘/窗口资源。
///
/// `RunEvent::Exit` 会走到这里；安装更新后主动 `process::exit` 的那条路径
/// 也必须显式调用，否则这些清理全被跳过。
pub(crate) fn shutdown_runtime(app: &tauri::AppHandle) {
    cloud_sync::cancel_auto_sync();
    process_watcher::stop_watcher();
    foreground_watch::shutdown();
    icc::shutdown_resolution_guard();
    color_backend::shutdown();
    amd::shutdown();
    app.cleanup_before_exit();
}

// Windows 会保留 ICC 关联和驱动颜色状态；启动界面读默认值时也必须同步恢复实际颜色。
// 先恢复，再让 watcher 对已运行的游戏补 Started，避免默认恢复覆盖游戏方案。
fn initialize_color_runtime(
    restore_default: impl FnOnce() -> Result<(), String>,
    start_controls: impl FnOnce(),
) -> Result<(), String> {
    let restored = restore_default();
    start_controls();
    restored
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // panic 兜底：任何线程的 panic 都落盘（logs/crash.log；调试会话中同时进会话日志）。
    // release 版没有控制台，不挂这个的话 panic 就是无声消失，「奇怪的 bug」再也找不到。
    std::panic::set_hook(Box::new(|info| {
        crate::debug_recorder::log_panic(&format!(
            "线程 {} ：{}",
            std::thread::current().name().unwrap_or("<unnamed>"),
            info
        ));
    }));

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            eprintln!("[single-instance] args={args:?}");
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
            // 协议启动（热启动）：第二个实例把 URL 转发给主实例的前端
            if let Some(url) = find_share_url_in_args(&args) {
                eprintln!("[single-instance] 转发协议链接 {url}");
                let _ = app.emit("share-deep-link", url);
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_global_shortcut::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec![admin::SILENT_ARG]),
        ))
        .manage(updater::UpdaterState::default())
        .manage(PendingShareUrl(std::sync::Mutex::new(None)))
        .setup(|app| {
            let handle = app.handle().clone();
            let settings = config::get_app_settings().unwrap_or_default();
            color_backend::initialize();

            // 分享链接协议：每用户注册到 HKCU，dev/绿色版/更新后路径自愈
            if let Err(err) = register_share_url_protocol() {
                eprintln!("share protocol register failed: {err}");
            }

            // 冷启动：协议链接随命令行传入，暂存等前端挂载后取走
            if let Some(url) = find_share_url_in_args(&std::env::args().collect::<Vec<_>>()) {
                app.state::<PendingShareUrl>()
                    .0
                    .lock()
                    .unwrap()
                    .replace(url);
            }

            // requireAdministrator 清单保证 release 进程必已提权。自启一律用计划任务，
            // 这里按设置覆盖注册/删除（重复注册可自愈启动参数与 exe 路径变更，含旧版迁移）。
            // dev 构建不自动注册，否则计划任务会指向 target 下的调试 exe。
            if !cfg!(debug_assertions) && admin::is_elevated() {
                let _ = admin::reconcile_autostart(
                    &handle,
                    settings.autostart,
                    settings.autostart_silent,
                );
            }
            // 旧版注册表自启项残留：提权清单下开机必弹 UAC，无条件清理
            {
                use tauri_plugin_autostart::ManagerExt;
                let _ = handle.autolaunch().disable();
            }

            // 迁移旧版多文件配置到 profiles.json（幂等，旧文件不存在时无操作）
            let _ = config::migrate_legacy_files();

            if let Err(error) = initialize_color_runtime(
                || tray::apply_default_config_from("startup"),
                || {
                    // 默认恢复完成后才开放颜色操作入口，避免覆盖启动期间的手动切换。
                    tray::init_tray(&handle).expect("Failed to init tray");
                    // 首次启动可能没有绑定，沿用原有错误处理。
                    let _ = shortcut::init_shortcuts(&handle);
                    process_watcher::init_watcher(&handle);
                },
            ) {
                eprintln!("[startup] Failed to restore default colors: {error}");
            }

            // 显示器拓扑监听（系统事件：WM_DISPLAYCHANGE / WM_DEVICECHANGE），
            // Win+P 投影、关显示器、热插拔时把最新显示器列表推给前端；
            // WM_DISPLAYCHANGE 同时独立发出颜色环境变化信号给恢复调度
            display_watch::start(&handle);

            // 分辨率切换 15 秒自动回滚看门狗（后端独立倒计时，防花屏/WebView 卡死）
            icc::init_resolution_guard(&handle);

            // 前台窗口监听（EVENT_SYSTEM_FOREGROUND，带消息循环的专用线程）：
            // 恢复调度的前台事件源；注册失败只记日志，不影响原有监听
            foreground_watch::start();

            // 云同步后台防抖调度初始化（仅在用户开启自动云同步后生效）
            cloud_sync::init(handle.clone());

            // 启动来源：带 --silent（开机自启）→ 保持隐藏仅进托盘；否则显示主窗口。
            // 主窗口在 tauri.conf.json 中初始 visible:false，避免非静默启动时的窗口闪现。
            let silent = std::env::args().any(|a| a == admin::SILENT_ARG);

            // 监听窗口关闭事件
            if let Some(window) = app.get_webview_window("main") {
                // 原生标题栏标注管理员状态（任务栏/Alt+Tab 同步可见，参考 v2rayN 的「以管理员身份运行」后缀）
                if admin::is_elevated() {
                    let base = window.title().unwrap_or_else(|_| "Filter Manage".to_string());
                    let _ = window.set_title(&format!("{base} - 以管理员身份运行"));
                }
                if !silent {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                window.on_window_event(move |event| {
                    if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                        // ⚠ 实际的关闭行为由前端 onCloseRequested 决定，不在这里。
                        // Tauri 只要检测到前端注册了 close-requested 监听器，就会自己
                        // 无条件 prevent_close（见 tauri 的 manager/window.rs），再把事件
                        // 抛给前端；前端不 preventDefault 时由 JS 包装层调 destroy()。
                        //
                        // 这里只保留一层兜底：前端尚未加载完（监听器还没注册）时，
                        // 若用户没选过关闭行为就先别让窗口关掉，否则他永远看不到询问弹窗。
                        let settings = config::get_app_settings().unwrap_or_default();
                        if !settings.close_prompted {
                            api.prevent_close();
                        }
                    }
                });
            }

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            // ICC
            icc::get_icc_profiles,
            icc::set_icc_profile,
            icc::get_current_icc_profile,
            icc::get_display_monitors,
            icc::get_display_modes,
            icc::set_display_mode,
            icc::apply_config_resolution,
            icc::apply_preset_resolution,
            icc::get_pending_resolution_confirmation,
            icc::confirm_resolution_change,
            icc::revert_resolution_change,
            icc::restore_default_icc_profile,
            icc::import_icc_profile,
            icc::delete_icc_profile,
            icc::import_market_plan_icc,
            icc::fetch_market_plan_icc_base64,
            icc::read_icc_file,
            icc::import_shared_icc,
            icc::export_icc_profile,
            icc::search_icc_profiles,
            icc::set_preview_image,
            icc::capture_icc_effect_preview,
            builtin_preview::get_builtin_preview_original,
            builtin_preview::render_builtin_icc_preview,
            icc::save_icc_effect_preview,
            icc::open_icc_effect_preview_directory,
            icc::open_icc_directory,
            icc::install_builtin_icc_profiles,
            // NVIDIA
            nvidia::set_nvidia_brightness,
            nvidia::set_nvidia_contrast,
            nvidia::set_nvidia_gamma,
            nvidia::set_nvidia_digital_vibrance,
            nvidia::set_nvidia_rgb_gain,
            nvidia::get_nvidia_settings,
            nvidia::get_dvc_default_ui_value,
            nvidia::get_dvc_capability,
            nvidia::sync_dvc_from_driver,
            color_backend::get_display_color_status,
            color_backend::set_display_color_backend,
            color_backend::apply_display_color_config,
            color_backend::open_display_device_manager,
            // Config
            config::save_config,
            config::load_config,
            config::list_configs,
            config::delete_config,
            config::rename_config,
            config::save_default_config,
            config::load_default_config,
            config::overwrite_default_config,
            config::get_app_settings,
            config::save_app_settings,
            config::cleanup_orphan_bindings,
            config::get_or_create_contributor_id,
            // Tray
            tray::refresh_tray_menu,
            // Shortcuts
            shortcut::bind_shortcut,
            shortcut::unbind_shortcut,
            shortcut::list_shortcut_bindings,
            shortcut::pause_shortcuts,
            shortcut::resume_shortcuts,
            // Autostart
            enable_autostart,
            disable_autostart,
            is_autostart_enabled,
            // Admin
            admin::is_running_as_admin,
            // Process Watcher
            process_watcher::get_process_rules,
            process_watcher::add_process_rule,
            process_watcher::update_process_rule,
            process_watcher::delete_process_rule,
            process_watcher::get_running_processes,
            process_watcher::set_process_watcher_enabled,
            process_watcher::get_watcher_status,
            // Updater
            updater::check_update,
            updater::download_update,
            updater::cancel_update_download,
            updater::install_update,
            // Announcements
            announcements::get_announcements,
            // Feature flags（客户端功能开关，后台下发）
            features::get_cached_feature_flags,
            features::fetch_feature_flags,
            // 接口环境（线上/预发，仅开发构建可切换）
            server_env::get_runtime_env,
            server_env::set_api_env,
            // 登录：Bearer 仅留在 Rust 与 Windows 凭据管理器。
            auth::auth_get_providers,
            auth::auth_send_email_code,
            auth::auth_email_register,
            auth::auth_email_login,
            auth::auth_send_password_reset_code,
            auth::auth_reset_email_password,
            auth::auth_get_saved_login,
            auth::auth_clear_saved_login,
            auth::auth_github_start,
            auth::auth_oauth_start,
            auth::auth_oauth_link_start,
            auth::auth_cancel_oauth,
            auth::auth_cancel_email,
            auth::auth_market_request,
            auth::plan_market_request,
            auth::auth_get_session,
            auth::auth_refresh,
            auth::auth_logout,
            auth::auth_bind_contributor,
            auth::account::auth_get_profile,
            auth::account::auth_update_profile,
            auth::account::auth_send_account_code,
            auth::account::auth_bind_email,
            auth::account::auth_set_password,
            auth::account::auth_cancel_account_operation,
            cloud_sync::cloud_sync_preview,
            cloud_sync::cloud_sync_status,
            cloud_sync::cloud_sync_upload,
            cloud_sync::cloud_sync_restore,
            cloud_sync::cloud_sync_get_auto_state,
            cloud_sync::cloud_sync_set_auto_config,
            cloud_sync::cloud_sync_check_remote,
            // Debug recorder（左上角图标连点 10 次 → 授权 → 记录 → 桌面报告）
            debug_recorder::debug_start,
            debug_recorder::debug_stop,
            debug_recorder::debug_status,
            debug_recorder::debug_note,
            debug_recorder::debug_copy_report_text,
            // 通用剪贴板（分享链接）
            debug_recorder::copy_text,
            debug_recorder::read_clipboard_text,
            // 分享链接协议（落地页一键唤起）
            get_pending_share_url,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                shutdown_runtime(app);
            }
        });
}

// === Autostart commands ===
// 自启一律使用计划任务（requireAdministrator 下注册表 Run 项会开机弹 UAC），
// 启动参数（静默托盘/显示窗口）由设置的 autostart_silent 决定；
// 旧版注册表项的清理在 admin::reconcile_autostart 中处理。

#[tauri::command]
fn enable_autostart(app: tauri::AppHandle) -> Result<(), String> {
    let silent = config::get_app_settings()
        .map(|s| s.autostart_silent)
        .unwrap_or(true);
    admin::reconcile_autostart(&app, true, silent)
}

#[tauri::command]
fn disable_autostart(app: tauri::AppHandle) -> Result<(), String> {
    admin::reconcile_autostart(&app, false, true)
}

#[tauri::command]
fn is_autostart_enabled(app: tauri::AppHandle) -> Result<bool, String> {
    use tauri_plugin_autostart::ManagerExt;
    let via_registry = app.autolaunch().is_enabled().unwrap_or(false);
    Ok(via_registry || admin::scheduled_task_exists())
}

#[cfg(test)]
mod startup_color_tests {
    use super::initialize_color_runtime;
    use std::cell::{Cell, RefCell};

    #[test]
    fn startup_without_a_game_replaces_persisted_game_colors_with_saved_defaults() {
        let display = RefCell::new(("game.icc", 80));
        let saved_default = ("desktop.icc", 60);

        initialize_color_runtime(
            || {
                *display.borrow_mut() = saved_default;
                Ok(())
            },
            || {},
        )
        .unwrap();

        assert_eq!(*display.borrow(), saved_default);
    }

    #[test]
    fn a_running_game_can_apply_its_rule_after_startup_restores_default_colors() {
        let display = RefCell::new(("stale-game.icc", 80));
        let saved_default = ("sRGB.icm", 50);
        let running_game = ("running-game.icc", 75);

        initialize_color_runtime(
            || {
                *display.borrow_mut() = saved_default;
                Ok(())
            },
            || {
                assert_eq!(*display.borrow(), saved_default);
                *display.borrow_mut() = running_game;
            },
        )
        .unwrap();

        assert_eq!(*display.borrow(), running_game);
    }

    #[test]
    fn a_default_restore_failure_is_reported_without_disabling_game_detection() {
        let watching = Cell::new(false);
        let result = initialize_color_runtime(
            || Err("ICC profile unavailable".into()),
            || watching.set(true),
        );

        assert!(watching.get());
        assert_eq!(result, Err("ICC profile unavailable".into()));
    }
}
