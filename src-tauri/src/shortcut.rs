use tauri::{AppHandle, Emitter};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::config::{self, ShortcutBinding};
use crate::tray;

/// 发送 Windows Toast 通知，每次弹出且不堆叠
#[cfg(windows)]
fn show_toast(body: &str) {
    use std::sync::atomic::{AtomicU32, Ordering};
    use windows::{
        Data::Xml::Dom::XmlDocument,
        UI::Notifications::{ToastNotification, ToastNotificationManager},
        core::HSTRING,
    };

    static COUNTER: AtomicU32 = AtomicU32::new(0);
    let idx = COUNTER.fetch_add(1, Ordering::Relaxed);
    let new_tag = format!("fm-switch-{}", idx);
    let app_id = HSTRING::from("com.filter-manage.app");

    // 移除上一条通知（避免堆叠）
    if idx > 0 {
        let old_tag = HSTRING::from(format!("fm-switch-{}", idx - 1));
        if let Ok(history) = ToastNotificationManager::History() {
            let _ = history.Remove(&old_tag);
        }
    }

    // 方案名是用户自由输入，含 & < > 等字符会破坏 XML；转义后再拼，避免 LoadXml 失败导致 panic
    let safe_body = body
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let xml = XmlDocument::new().unwrap();
    if xml
        .LoadXml(&HSTRING::from(format!(
            r#"<toast><visual><binding template="ToastGeneric"><text>Filter Manage</text><text>{}</text></binding></visual></toast>"#,
            safe_body
        )))
        .is_err()
    {
        return;
    }

    if let Ok(toast) = ToastNotification::CreateToastNotification(&xml) {
        let _ = toast.SetTag(&HSTRING::from(new_tag));
        if let Ok(notifier) = ToastNotificationManager::CreateToastNotifierWithId(&app_id) {
            let _ = notifier.Show(&toast);
        }
    }
}

#[cfg(not(windows))]
fn show_toast(_body: &str) {}

/// 应用启动时注册所有已保存的快捷键。
///
/// 单个绑定失败不中断其余绑定：旧版本可能存过当前解析器不认的字符串，
/// 之前这里用 `?` 直接返回，一条坏数据就让后面所有快捷键永久失效。
pub fn init_shortcuts(app: &AppHandle) -> Result<(), String> {
    let settings = match config::cleanup_orphan_bindings(app.clone()) {
        Ok(cleaned) => {
            if !cleaned.removed_shortcuts.is_empty() {
                let items: Vec<String> = cleaned
                    .removed_shortcuts
                    .iter()
                    .map(|b| format!("{} → {}", b.shortcut, b.config_name))
                    .collect();
                eprintln!(
                    "[shortcut] 已自动清理 {} 条失效快捷键绑定：{}",
                    items.len(),
                    items.join("、")
                );
            }
            cleaned.settings
        }
        Err(_) => config::get_app_settings()?,
    };
    let existing_configs = config::list_configs().unwrap_or_default();
    let existing_names: Vec<&str> = existing_configs.iter().map(|c| c.name.as_str()).collect();
    let mut failed: Vec<String> = Vec::new();
    for binding in &settings.shortcuts {
        // 跳过方案已被删除的孤儿绑定（__default__ 是特殊的恢复默认，始终保留）
        if binding.config_name != "__default__" && !existing_names.contains(&binding.config_name.as_str()) {
            continue;
        }
        if let Err(e) = register_shortcut(app, binding) {
            eprintln!(
                "[shortcut] 注册 '{}' → '{}' 失败: {e}",
                binding.shortcut, binding.config_name
            );
            failed.push(binding.shortcut.clone());
        }
    }
    if failed.is_empty() {
        Ok(())
    } else {
        Err(format!("以下快捷键注册失败：{}", failed.join("、")))
    }
}

/// 注册单个快捷键
fn register_shortcut(app: &AppHandle, binding: &ShortcutBinding) -> Result<(), String> {
    let shortcut_str = binding.shortcut.clone();
    let config_name = binding.config_name.clone();

    let shortcut: Shortcut = shortcut_str
        .parse()
        .map_err(|e| format!("Invalid shortcut '{}': {:?}", shortcut_str, e))?;

    app.global_shortcut().on_shortcut(shortcut, move |_app, _shortcut, event| {
        if event.state() == ShortcutState::Pressed {
            let notify = config::get_app_settings()
                .map(|s| s.shortcut_notification)
                .unwrap_or(true);
            if config_name == "__default__" {
                let _ = tray::apply_default_config_from("shortcut");
                let _ = _app.emit("config-applied", "__default__");
                if notify { show_toast("已切换到默认方案"); }
            } else if let Ok(cfg) = config::load_config(config_name.clone()) {
                let _ = tray::apply_color_config_from("shortcut", &cfg);
                let _ = _app.emit("config-applied", &config_name);
                if notify { show_toast(&format!("已切换到方案：{}", config_name)); }
            }
        }
    }).map_err(|e| format!("Failed to register shortcut '{}': {}", shortcut_str, e))?;

    Ok(())
}

/// 注销单个快捷键（失败时忽略——可能从未注册过，如启动时被跳过的孤儿绑定）
pub(crate) fn unregister_shortcut(app: &AppHandle, shortcut_str: &str) {
    if let Ok(shortcut) = shortcut_str.parse::<Shortcut>() {
        let _ = app.global_shortcut().unregister(shortcut);
    }
}

/// 方案重命名后重新注册热键回调，确保回调闭包指向最新方案名
pub(crate) fn reregister_shortcut(app: &AppHandle, binding: &ShortcutBinding) {
    unregister_shortcut(app, &binding.shortcut);
    if let Err(e) = register_shortcut(app, binding) {
        eprintln!(
            "[shortcut] 重注册 '{}' → '{}' 失败: {e}",
            binding.shortcut, binding.config_name
        );
    }
}

/// Tauri 命令：绑定快捷键到方案
#[tauri::command]
pub fn bind_shortcut(app: AppHandle, shortcut: String, config_name: String) -> Result<(), String> {
    let shortcut = shortcut.trim().to_string();
    if shortcut.is_empty() {
        return Err("快捷键不能为空".into());
    }
    config::update_app_settings(|settings, presets| {
        if config_name != "__default__" && !presets.iter().any(|c| c.name == config_name) {
            return Err(format!("Config '{}' not found", config_name));
        }
        let pruned = config::prune_orphan_bindings(settings, presets);
        for removed in &pruned.removed_shortcuts {
            unregister_shortcut(&app, &removed.shortcut);
        }
        if let Some(existing) = settings
            .shortcuts
            .iter()
            .find(|b| b.shortcut.trim().eq_ignore_ascii_case(&shortcut))
        {
            if existing.config_name != config_name {
                return Err(format!("快捷键 '{}' 已绑定到方案 '{}'", shortcut, existing.config_name));
            }
            return Ok(());
        }
        if let Some(pos) = settings.shortcuts.iter().position(|b| b.config_name == config_name) {
            let old = settings.shortcuts.remove(pos);
            unregister_shortcut(&app, &old.shortcut);
        }
        let binding = ShortcutBinding { shortcut: shortcut.clone(), config_name };
        register_shortcut(&app, &binding)?;
        settings.shortcuts.push(binding);
        Ok(())
    })
}

/// Tauri 命令：解绑快捷键
#[tauri::command]
pub fn unbind_shortcut(app: AppHandle, config_name: String) -> Result<(), String> {
    config::update_app_settings(|settings, _| {
        if let Some(pos) = settings.shortcuts.iter().position(|b| b.config_name == config_name) {
            let binding = settings.shortcuts.remove(pos);
            unregister_shortcut(&app, &binding.shortcut);
        }
        Ok(())
    })
}

/// Tauri 命令：获取所有快捷键绑定
#[tauri::command]
pub fn list_shortcut_bindings() -> Result<Vec<ShortcutBinding>, String> {
    let settings = config::get_app_settings()?;
    Ok(settings.shortcuts)
}

/// Tauri 命令：暂停所有全局快捷键（前端录制新快捷键时调用，
/// 避免待录制的组合键被已注册的全局快捷键拦截，导致输入框收不到按键）
#[tauri::command]
pub fn pause_shortcuts(app: AppHandle) -> Result<(), String> {
    app.global_shortcut()
        .unregister_all()
        .map_err(|e| format!("Failed to pause shortcuts: {}", e))
}

/// Tauri 命令：恢复所有全局快捷键（录制结束或取消后调用，从设置重新注册）
#[tauri::command]
pub fn resume_shortcuts(app: AppHandle) -> Result<(), String> {
    let _ = app.global_shortcut().unregister_all();
    init_shortcuts(&app)
}
