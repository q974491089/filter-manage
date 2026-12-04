use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

// ─── 公共数据类型 ────────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ColorConfig {
    pub name: String,
    pub icon: Option<String>,
    pub brightness: i32,
    pub contrast: i32,
    pub gamma: f64,
    pub digital_vibrance: i32,
    /// RGB 增益内部标度 -100..+100，缺省 0（兼容旧方案）
    #[serde(default)]
    pub rgb_r: i32,
    #[serde(default)]
    pub rgb_g: i32,
    #[serde(default)]
    pub rgb_b: i32,
    /// 目标分辨率 "宽x高"（如 "1024x768"），应用方案时切换到该分辨率；
    /// None = 方案不调节分辨率（旧方案兼容），但会还原本应用此前改过的分辨率
    #[serde(default)]
    pub resolution: Option<String>,
    pub icc_profile: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ShortcutBinding {
    pub shortcut: String,
    pub config_name: String,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ProcessRule {
    pub id: String,
    pub process_name: String,
    pub config_name: String,
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub restore_on_exit: bool,
}

// ─── AppStore — 统一单文件结构 ───────────────────────────────────────────────
//
// 存储路径：%APPDATA%\filter-manage\app.json
//
// 云端同步说明：
//   - 同步全量 app.json 即可恢复所有预设和设置
//   - 不希望跨设备同步的字段（如 autostart）由前端在上传前排除
//   - 后端不感知云同步，保持单一职责

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AppSettings {
    #[serde(default)]
    pub close_to_tray: Option<bool>,
    #[serde(default)]
    pub close_prompted: bool,
    #[serde(default)]
    pub autostart: bool,
    /// 自启时是否静默进托盘（true=仅托盘不弹窗，false=显示主窗口）；旧配置缺省按静默处理
    #[serde(default = "default_true")]
    pub autostart_silent: bool,
    #[serde(default)]
    pub tray_presets: Vec<String>,
    #[serde(default)]
    pub shortcuts: Vec<ShortcutBinding>,
    #[serde(default = "default_true")]
    pub shortcut_notification: bool,
    #[serde(default = "default_true")]
    pub process_watcher_enabled: bool,
    #[serde(default = "default_true")]
    pub process_notification: bool,
    #[serde(default)]
    pub process_rules: Vec<ProcessRule>,
    /// 匿名投稿标识；首次投稿时生成，后续登录可绑定到账号
    #[serde(default)]
    pub contributor_id: String,
    /// 接口环境覆盖（仅开发构建生效）："" = 线上，"staging" = 预发。
    /// 正式版在 server_env 中强制忽略此值，见 src/server_env.rs。
    #[serde(default)]
    pub api_env: String,
    /// 是否开启自动云同步（本地偏好，不进 SyncManifest）
    #[serde(default)]
    pub cloud_auto_sync: bool,
    /// 云同步是否包含快捷键与进程规则（本地偏好，默认 true，自动与手动同步共用）
    #[serde(default = "default_true")]
    pub cloud_sync_automation: bool,
}

fn default_true() -> bool { true }

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            close_to_tray: None,
            close_prompted: false,
            autostart: false,
            autostart_silent: true,
            tray_presets: Vec::new(),
            shortcuts: Vec::new(),
            shortcut_notification: true,
            process_watcher_enabled: true,
            process_notification: true,
            process_rules: Vec::new(),
            contributor_id: String::new(),
            api_env: String::new(),
            cloud_auto_sync: false,
            cloud_sync_automation: true,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub(crate) struct AppStore {
    /// 格式版本，当前为 1
    pub(crate) version: u32,
    /// 默认预设名称
    #[serde(default)]
    pub(crate) default_preset: Option<String>,
    /// 所有颜色预设
    #[serde(default)]
    pub(crate) presets: Vec<ColorConfig>,
    /// 应用设置
    #[serde(default)]
    pub(crate) settings: AppSettings,
}

impl Default for AppStore {
    fn default() -> Self {
        Self {
            version: 1,
            default_preset: None,
            presets: Vec::new(),
            settings: AppSettings::default(),
        }
    }
}

const APP_FILE: &str = "app.json";
const DEFAULT_CONFIG_NAME: &str = "__default__";

// 将云恢复的版本复核与配置提交串行化；所有配置写入先取本锁。
static STORE_TRANSACTION: std::sync::Mutex<()> = std::sync::Mutex::new(());
pub(crate) fn lock_store() -> Result<std::sync::MutexGuard<'static, ()>, String> {
    STORE_TRANSACTION.lock().map_err(|_| "配置状态锁不可用".into())
}

// ─── AppStore 读写 ───────────────────────────────────────────────────────────

pub(crate) fn read_store() -> Result<AppStore, String> {
    let path = app_path()?;
    read_store_from(&path)
}

fn read_store_from(path: &Path) -> Result<AppStore, String> {
    if !path.exists() {
        return Ok(AppStore::default());
    }
    let json = fs::read_to_string(path)
        .map_err(|e| format!("Failed to read app.json: {}", e))?;

    // 主文件解析失败时自动降级读备份
    match serde_json::from_str::<AppStore>(&json) {
        Ok(store) => Ok(store),
        Err(_) => {
            let bak = path.with_extension("json.bak");
            if bak.exists() {
                if let Ok(bak_json) = fs::read_to_string(&bak) {
                    if let Ok(store) = serde_json::from_str::<AppStore>(&bak_json) {
                        return Ok(store);
                    }
                }
            }
            // 备份也读不了，返回默认值（总比崩溃好）
            Ok(AppStore::default())
        }
    }
}

pub(crate) fn write_store(store: &AppStore) -> Result<(), String> {
    let path = app_path()?;
    write_store_to(&path, store)
}

fn write_store_to(path: &Path, store: &AppStore) -> Result<(), String> {
    let json = serde_json::to_string_pretty(store)
        .map_err(|e| format!("Failed to serialize app store: {}", e))?;

    // 写前备份（app.json.bak），损坏时可手动恢复。
    // 只在现有主文件能正常解析时才覆盖备份——否则一个损坏的主文件会把最后一份可用备份冲掉。
    if path.exists() {
        let main_ok = fs::read_to_string(path)
            .ok()
            .and_then(|s| serde_json::from_str::<AppStore>(&s).ok())
            .is_some();
        if main_ok {
            let _ = fs::copy(path, path.with_extension("json.bak"));
        }
    }

    // 原子写：先写临时文件并 fsync（防断电后出现全 0 文件），再 rename
    let tmp = path.with_extension("json.tmp");
    {
        use std::io::Write;
        let mut f = fs::File::create(&tmp)
            .map_err(|e| format!("Failed to create app.json.tmp: {}", e))?;
        f.write_all(json.as_bytes())
            .map_err(|e| format!("Failed to write app.json.tmp: {}", e))?;
        f.sync_all()
            .map_err(|e| format!("Failed to flush app.json.tmp: {}", e))?;
    }
    fs::rename(&tmp, path)
        .map_err(|e| format!("Failed to rename app.json.tmp: {}", e))
}

fn app_path() -> Result<PathBuf, String> {
    Ok(get_config_dir()?.join(APP_FILE))
}

// ─── 旧格式迁移 ──────────────────────────────────────────────────────────────
//
// 兼容两代旧格式：
//   1. 旧多文件格式：每个预设一个 *.json + __settings__.json
//   2. 过渡格式：profiles.json + __settings__.json
//
// 迁移是幂等的，旧文件迁移成功后删除。

/// 旧版散落单预设文件（v0.2.0~v0.2.8）的内容特征白名单结构。
///
/// 判定规则（全部满足才视为旧版单预设，其他 JSON 静默忽略，无需维护黑名单）：
/// 1. 字段集合严格匹配（`deny_unknown_fields` 拒绝任意非预设字段）；
/// 2. 包含旧版必填颜色字段（`name` / `brightness` / `contrast` / `gamma` / `digital_vibrance`）；
/// 3. `name` 非空且与文件名主干一致（旧版一律以 `format!("{}.json", config.name)` 落盘）。
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LegacyPresetFile {
    name: String,
    #[serde(default)]
    icon: Option<String>,
    brightness: i32,
    contrast: i32,
    gamma: f64,
    digital_vibrance: i32,
    #[serde(default)]
    rgb_r: i32,
    #[serde(default)]
    rgb_g: i32,
    #[serde(default)]
    rgb_b: i32,
    #[serde(default)]
    resolution: Option<String>,
    #[serde(default)]
    icc_profile: Option<String>,
}

fn parse_legacy_preset_file(stem: &str, json: &str) -> Option<ColorConfig> {
    if stem.is_empty() {
        return None;
    }
    let legacy = serde_json::from_str::<LegacyPresetFile>(json).ok()?;
    if legacy.name.is_empty() || !legacy.name.eq_ignore_ascii_case(stem) {
        return None;
    }
    Some(ColorConfig {
        name: legacy.name,
        icon: legacy.icon,
        brightness: legacy.brightness,
        contrast: legacy.contrast,
        gamma: legacy.gamma,
        digital_vibrance: legacy.digital_vibrance,
        rgb_r: legacy.rgb_r,
        rgb_g: legacy.rgb_g,
        rgb_b: legacy.rgb_b,
        resolution: legacy.resolution,
        icc_profile: legacy.icc_profile,
    })
}

pub fn migrate_legacy_files() -> Result<(), String> {
    let _transaction = lock_store()?;
    let config_dir = get_config_dir()?;
    migrate_legacy_files_in(&config_dir)
}

fn migrate_legacy_files_in(config_dir: &Path) -> Result<(), String> {
    let app_file = config_dir.join(APP_FILE);
    // app.json 已存在说明已经在使用单文件格式（已完成迁移或新版首次保存），
    // 不再扫描全目录旧预设，避免误扫其他模块同目录写入的 JSON 文件。
    if app_file.exists() {
        return Ok(());
    }

    let mut store = read_store_from(&app_file)?;
    let mut existing: std::collections::HashSet<String> =
        store.presets.iter().map(|p| p.name.clone()).collect();
    let mut dirty = false;

    // 只有「内容确实进了新库」的旧文件才登记在这里，等 write_store 成功之后再删。
    // 之前是先删后写、而且解析失败的文件也照删，中途失败就等于旧配置没了、新的也没写进去。
    let mut consumed: Vec<PathBuf> = Vec::new();

    // 迁移 __settings__.json
    let settings_path = config_dir.join("__settings__.json");
    if settings_path.exists() {
        let mut migrated = false;
        if let Ok(json) = fs::read_to_string(&settings_path) {
            if let Ok(settings) = serde_json::from_str::<AppSettings>(&json) {
                store.settings = settings;
                dirty = true;
                migrated = true;
            }
        }
        if migrated {
            consumed.push(settings_path);
        } else {
            eprintln!("[migrate] __settings__.json 解析失败，保留原文件");
        }
    }

    // 迁移 profiles.json（过渡格式）
    let profiles_path = config_dir.join("profiles.json");
    if profiles_path.exists() {
        #[derive(Deserialize)]
        struct ProfileStore {
            #[serde(default)]
            default_preset: Option<String>,
            #[serde(default)]
            presets: Vec<ColorConfig>,
        }
        let mut migrated = false;
        if let Ok(json) = fs::read_to_string(&profiles_path) {
            if let Ok(ps) = serde_json::from_str::<ProfileStore>(&json) {
                // 只有默认方案也要标记 dirty：否则 write_store 被跳过、文件却被删，
                // default_preset 就凭空丢了
                if store.default_preset.is_none() && ps.default_preset.is_some() {
                    store.default_preset = ps.default_preset;
                    dirty = true;
                }
                for preset in ps.presets {
                    if existing.insert(preset.name.clone()) {
                        store.presets.push(preset);
                        dirty = true;
                    }
                }
                migrated = true;
            }
        }
        if migrated {
            consumed.push(profiles_path);
        } else {
            eprintln!("[migrate] profiles.json 解析失败，保留原文件");
        }
    }

    // 迁移散落的单个 *.json 预设文件（按内容特征白名单识别，不匹配的 JSON 静默跳过）
    if let Ok(entries) = fs::read_dir(config_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() || path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let file_name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("");
            // 仅跳过本迁移流程自己管理的固定入口文件，不依赖外部模块文件名的黑名单
            if file_name.eq_ignore_ascii_case(APP_FILE)
                || file_name.eq_ignore_ascii_case("__settings__.json")
                || file_name.eq_ignore_ascii_case("profiles.json")
            {
                continue;
            }
            let stem = path
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            let Ok(json) = fs::read_to_string(&path) else {
                continue;
            };
            let Some(mut config) = parse_legacy_preset_file(&stem, &json) else {
                continue;
            };
            if existing.insert(stem.clone()) {
                if stem == DEFAULT_CONFIG_NAME {
                    config.name = DEFAULT_CONFIG_NAME.to_string();
                    if store.default_preset.is_none() {
                        store.default_preset = Some(DEFAULT_CONFIG_NAME.to_string());
                    }
                }
                store.presets.push(config);
                dirty = true;
            }
            consumed.push(path);
        }
    }

    if dirty {
        write_store_to(&app_file, &store)?;
    }

    // 落盘成功之后才删旧文件：write_store 失败会直接返回 Err，旧配置原样留着下次再迁
    for path in consumed {
        let _ = fs::remove_file(&path);
    }

    Ok(())
}

// ─── 颜色预设命令（签名与旧版完全兼容）──────────────────────────────────────

#[tauri::command]
pub fn save_config(config: ColorConfig) -> Result<(), String> {
    {
        let _transaction = lock_store()?;
        let mut store = read_store()?;
        if let Some(existing) = store.presets.iter_mut().find(|p| p.name == config.name) {
            *existing = config;
        } else {
            store.presets.push(config);
        }
        write_store(&store)?;
    }
    crate::cloud_sync::notify_local_change();
    Ok(())
}

#[tauri::command]
pub fn load_config(name: String) -> Result<ColorConfig, String> {
    let store = read_store()?;
    store.presets.into_iter().find(|p| p.name == name)
        .ok_or_else(|| format!("Config '{}' not found", name))
}

#[tauri::command]
pub fn list_configs() -> Result<Vec<ColorConfig>, String> {
    let store = read_store()?;
    let mut configs: Vec<ColorConfig> = store.presets.iter()
        .filter(|p| p.name != DEFAULT_CONFIG_NAME)
        .cloned()
        .collect();
    configs.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(configs)
}

#[derive(Debug, Default)]
pub(crate) struct OrphanPruneReport {
    pub removed_shortcuts: Vec<ShortcutBinding>,
    pub removed_process_rules: usize,
    pub removed_tray_presets: usize,
}

impl OrphanPruneReport {
    pub(crate) fn has_removed(&self) -> bool {
        !self.removed_shortcuts.is_empty()
            || self.removed_process_rules > 0
            || self.removed_tray_presets > 0
    }
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OrphanCleanupResult {
    pub settings: AppSettings,
    pub removed_shortcuts: Vec<ShortcutBinding>,
    pub removed_process_rules: usize,
    pub removed_tray_presets: usize,
}

/// 清理指向不存在方案的孤儿快捷键、进程规则和托盘方案，并去重快捷键。
/// 所有设置持久化路径与快捷键页检测共用此规则，防止孤儿绑定写入或滞留。
pub(crate) fn prune_orphan_bindings(
    settings: &mut AppSettings,
    presets: &[ColorConfig],
) -> OrphanPruneReport {
    let valid_user_preset = |name: &str| {
        name != DEFAULT_CONFIG_NAME && presets.iter().any(|p| p.name == name)
    };
    let valid_target = |name: &str| name == DEFAULT_CONFIG_NAME || valid_user_preset(name);

    let mut report = OrphanPruneReport::default();

    let mut seen_shortcuts = std::collections::HashSet::new();
    let mut seen_configs = std::collections::HashSet::new();
    let mut kept_shortcuts = Vec::with_capacity(settings.shortcuts.len());
    for binding in settings.shortcuts.drain(..) {
        let normalized = binding.shortcut.trim().to_lowercase();
        let keep = !normalized.is_empty()
            && valid_target(&binding.config_name)
            && seen_shortcuts.insert(normalized)
            && seen_configs.insert(binding.config_name.clone());
        if keep {
            kept_shortcuts.push(binding);
        } else {
            report.removed_shortcuts.push(binding);
        }
    }
    settings.shortcuts = kept_shortcuts;

    let rules_before = settings.process_rules.len();
    settings
        .process_rules
        .retain(|r| valid_target(&r.config_name));
    report.removed_process_rules = rules_before - settings.process_rules.len();

    let tray_before = settings.tray_presets.len();
    let mut seen_tray = std::collections::HashSet::new();
    settings
        .tray_presets
        .retain(|name| valid_user_preset(name) && seen_tray.insert(name.clone()));
    report.removed_tray_presets = tray_before - settings.tray_presets.len();

    report
}

#[tauri::command]
pub fn delete_config(app: tauri::AppHandle, name: String) -> Result<(), String> {
    let (old, new, removed_shortcuts) = {
        let _transaction = lock_store()?;
        let mut store = read_store()?;
        let before = store.presets.len();
        store.presets.retain(|p| p.name != name);
        if store.presets.len() == before {
            return Err(format!("Config '{}' not found", name));
        }
        if store.default_preset.as_deref() == Some(name.as_str()) {
            store.default_preset = None;
        }
        let old = store.settings.clone();
        // 级联清理引用被删方案的设置，避免留下指向不存在方案的孤儿快捷键/规则/托盘项
        let removed_shortcuts: Vec<String> = store
            .settings
            .shortcuts
            .iter()
            .filter(|s| s.config_name == name)
            .map(|s| s.shortcut.clone())
            .collect();
        store.settings.shortcuts.retain(|s| s.config_name != name);
        store.settings.process_rules.retain(|r| r.config_name != name);
        store.settings.tray_presets.retain(|t| *t != name);
        write_store(&store)?;
        (old, store.settings, removed_shortcuts)
    };
    for shortcut in &removed_shortcuts {
        crate::shortcut::unregister_shortcut(&app, shortcut);
    }
    crate::process_watcher::resubscribe_if_process_settings_changed(&old, &new);
    crate::cloud_sync::notify_local_change();
    Ok(())
}

#[tauri::command]
pub fn rename_config(app: tauri::AppHandle, old_name: String, new_name: String) -> Result<(), String> {
    if old_name == new_name {
        return Ok(());
    }
    let (old, new, rebound_shortcuts) = {
        let _transaction = lock_store()?;
        let mut store = read_store()?;
        if store.presets.iter().any(|p| p.name == new_name) {
            return Err(format!("Config '{}' already exists", new_name));
        }
        let preset = store.presets.iter_mut()
            .find(|p| p.name == old_name)
            .ok_or_else(|| format!("Config '{}' not found", old_name))?;
        preset.name = new_name.clone();
        if store.default_preset.as_deref() == Some(old_name.as_str()) {
            store.default_preset = Some(new_name.clone());
        }
        let old = store.settings.clone();
        // 级联更新引用旧名的设置，否则快捷键/进程规则/托盘列表会指向不存在的方案而静默失效
        let mut rebound_shortcuts = Vec::new();
        for s in store.settings.shortcuts.iter_mut() {
            if s.config_name == old_name {
                s.config_name = new_name.clone();
                rebound_shortcuts.push(s.clone());
            }
        }
        for r in store.settings.process_rules.iter_mut() {
            if r.config_name == old_name {
                r.config_name = new_name.clone();
            }
        }
        for t in store.settings.tray_presets.iter_mut() {
            if *t == old_name {
                *t = new_name.clone();
            }
        }
        write_store(&store)?;
        (old, store.settings, rebound_shortcuts)
    };
    for binding in &rebound_shortcuts {
        crate::shortcut::reregister_shortcut(&app, binding);
    }
    crate::process_watcher::resubscribe_if_process_settings_changed(&old, &new);
    crate::cloud_sync::notify_local_change();
    Ok(())
}

#[tauri::command]
pub fn save_default_config(config: ColorConfig) -> Result<(), String> {
    let _transaction = lock_store()?;
    let mut store = read_store()?;
    if store.presets.iter().any(|p| p.name == DEFAULT_CONFIG_NAME) {
        return Ok(());
    }
    let mut default = config;
    default.name = DEFAULT_CONFIG_NAME.to_string();
    store.presets.push(default);
    store.default_preset = Some(DEFAULT_CONFIG_NAME.to_string());
    write_store(&store)
}

#[tauri::command]
pub fn overwrite_default_config(config: ColorConfig) -> Result<(), String> {
    let _transaction = lock_store()?;
    let mut store = read_store()?;
    let mut default = config;
    default.name = DEFAULT_CONFIG_NAME.to_string();
    if let Some(existing) = store.presets.iter_mut().find(|p| p.name == DEFAULT_CONFIG_NAME) {
        *existing = default;
    } else {
        store.presets.push(default);
    }
    store.default_preset = Some(DEFAULT_CONFIG_NAME.to_string());
    write_store(&store)
}

#[tauri::command]
pub fn load_default_config() -> Result<Option<ColorConfig>, String> {
    let store = read_store()?;
    Ok(store.presets.into_iter().find(|p| p.name == DEFAULT_CONFIG_NAME))
}

// ─── 应用设置命令（签名与旧版完全兼容）──────────────────────────────────────

#[tauri::command]
pub fn get_app_settings() -> Result<AppSettings, String> {
    Ok(read_store()?.settings)
}

// 原生规则/快捷键修改必须在同一事务内读取和编辑设置，防止覆盖刚恢复的规则。
pub(crate) fn update_app_settings<T>(
    edit: impl FnOnce(&mut AppSettings, &[ColorConfig]) -> Result<T, String>,
) -> Result<T, String> {
    let (result, old, new) = update_settings_transaction(&STORE_TRANSACTION, read_store, write_store, edit)?;
    crate::process_watcher::resubscribe_if_process_settings_changed(&old, &new);
    if old.shortcuts != new.shortcuts || old.process_rules != new.process_rules {
        crate::cloud_sync::notify_local_change();
    }
    Ok(result)
}

fn update_settings_transaction<T>(
    transaction: &std::sync::Mutex<()>,
    read: impl FnOnce() -> Result<AppStore, String>,
    write: impl FnOnce(&AppStore) -> Result<(), String>,
    edit: impl FnOnce(&mut AppSettings, &[ColorConfig]) -> Result<T, String>,
) -> Result<(T, AppSettings, AppSettings), String> {
    let _guard = transaction.lock().map_err(|_| "配置状态锁不可用")?;
    let mut store = read()?;
    let old = store.settings.clone();
    let result = edit(&mut store.settings, &store.presets)?;
    write(&store)?;
    Ok((result, old, store.settings))
}

#[tauri::command]
pub fn save_app_settings(app: tauri::AppHandle, mut settings: AppSettings) -> Result<(), String> {
    let (old, new, removed_shortcuts) = {
        let _transaction = lock_store()?;
        let mut store = read_store()?;
        // 前端设置表单不感知 contributor_id / api_env / 云同步偏好；整包保存时不能把它们覆盖。
        if settings.contributor_id.trim().is_empty() {
            settings.contributor_id = store.settings.contributor_id.clone();
        }
        if settings.api_env.trim().is_empty() && !store.settings.api_env.is_empty() {
            settings.api_env = store.settings.api_env.clone();
        }
        settings.cloud_auto_sync = store.settings.cloud_auto_sync;
        settings.cloud_sync_automation = store.settings.cloud_sync_automation;
        // 强制剔除指向不存在方案的孤儿绑定，防止过期前端状态把已删/改名的快捷键写回磁盘。
        let pruned = prune_orphan_bindings(&mut settings, &store.presets);
        let old = store.settings.clone();
        store.settings = settings;
        write_store(&store)?;
        (old, store.settings, pruned.removed_shortcuts)
    };
    for binding in &removed_shortcuts {
        crate::shortcut::unregister_shortcut(&app, &binding.shortcut);
    }
    // ConfigManager 等经整包 settings 改 process_rules 时也要重订 WMI
    crate::process_watcher::resubscribe_if_process_settings_changed(&old, &new);
    if old.shortcuts != new.shortcuts || old.process_rules != new.process_rules {
        crate::cloud_sync::notify_local_change();
    }
    Ok(())
}

/// 扫描并清理指向不存在方案的孤儿快捷键、进程规则与托盘方案。
/// 返回清理后的最新设置与被移除条目，供启动初始化和设置「快捷键」页自动修复使用。
#[tauri::command]
pub fn cleanup_orphan_bindings(app: tauri::AppHandle) -> Result<OrphanCleanupResult, String> {
    let (old, new, pruned) = {
        let _transaction = lock_store()?;
        let mut store = read_store()?;
        let old = store.settings.clone();
        let pruned = prune_orphan_bindings(&mut store.settings, &store.presets);
        if pruned.has_removed() {
            write_store(&store)?;
        }
        (old, store.settings, pruned)
    };
    for binding in &pruned.removed_shortcuts {
        crate::shortcut::unregister_shortcut(&app, &binding.shortcut);
    }
    if pruned.removed_process_rules > 0 {
        crate::process_watcher::resubscribe_if_process_settings_changed(&old, &new);
    }
    if pruned.removed_tray_presets > 0 {
        let _ = crate::tray::refresh_tray_menu(app);
    }
    if !pruned.removed_shortcuts.is_empty() || pruned.removed_process_rules > 0 {
        crate::cloud_sync::notify_local_change();
    }
    Ok(OrphanCleanupResult {
        settings: new,
        removed_shortcuts: pruned.removed_shortcuts,
        removed_process_rules: pruned.removed_process_rules,
        removed_tray_presets: pruned.removed_tray_presets,
    })
}

/// 返回本地匿名投稿 UUID；不存在时生成并写回设置。
/// 用随机 UUID 而不是 MAC/MachineGuid：不采集硬件标识，后续登录可直接绑定账号。
#[tauri::command]
pub fn get_or_create_contributor_id() -> Result<String, String> {
    let _transaction = lock_store()?;
    let mut store = read_store()?;
    if store.settings.contributor_id.trim().is_empty() {
        store.settings.contributor_id = uuid::Uuid::new_v4().to_string();
        write_store(&store)?;
    }
    Ok(store.settings.contributor_id.clone())
}

// ─── 工具函数 ────────────────────────────────────────────────────────────────

pub(crate) fn get_config_dir() -> Result<PathBuf, String> {
    let app_dir = dirs::config_dir()
        .ok_or_else(|| "Failed to get config directory".to_string())?
        .join("filter-manage");
    if !app_dir.exists() {
        fs::create_dir_all(&app_dir)
            .map_err(|e| format!("Failed to create config directory: {}", e))?;
    }
    Ok(app_dir)
}

#[cfg(test)]
mod settings_transaction_tests {
    use super::*;
    use std::sync::{Arc, Mutex, mpsc};

    #[test]
    fn native_settings_edits_read_after_a_pending_restore_and_keep_its_rules() {
        let transaction = Arc::new(Mutex::new(()));
        let state = Arc::new(Mutex::new(AppStore::default()));
        let guard = transaction.lock().unwrap();
        let (started, ready) = mpsc::channel();
        let worker_transaction = transaction.clone();
        let worker_state = state.clone();
        let worker = std::thread::spawn(move || {
            started.send(()).unwrap();
            update_settings_transaction(&worker_transaction,
                || Ok(worker_state.lock().unwrap().clone()),
                |store| { *worker_state.lock().unwrap() = store.clone(); Ok(()) },
                |settings, _| { settings.shortcuts.push(ShortcutBinding {shortcut:"Ctrl+1".into(),config_name:"native".into()}); Ok(()) }
            ).unwrap();
        });
        ready.recv_timeout(std::time::Duration::from_secs(2)).unwrap();
        state.lock().unwrap().settings.process_rules.push(ProcessRule {
            id:"restored".into(),process_name:"game.exe".into(),config_name:"cloud".into(),enabled:true,restore_on_exit:true,
        });
        drop(guard);
        worker.join().unwrap();
        let saved = state.lock().unwrap();
        assert_eq!(saved.settings.process_rules[0].id,"restored");
        assert_eq!(saved.settings.shortcuts[0].config_name,"native");
    }
}

#[cfg(test)]
mod legacy_migration_tests {
    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "filter-manage-config-migrate-test-{}",
                uuid::Uuid::new_v4()
            ));
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sample_preset(name: &str) -> ColorConfig {
        ColorConfig {
            name: name.to_string(),
            icon: None,
            brightness: 50,
            contrast: 50,
            gamma: 1.0,
            digital_vibrance: 50,
            rgb_r: 0,
            rgb_g: 0,
            rgb_b: 0,
            resolution: None,
            icc_profile: None,
        }
    }

    #[test]
    fn whitelist_accepts_only_valid_legacy_preset_structure_and_matching_name() {
        // v0.2.0 真实旧预设（无 icon/rgb/resolution 字段）
        let v020 = r#"{"name":"CS2","brightness":50,"contrast":55,"gamma":1.1,"digital_vibrance":75,"icc_profile":null}"#;
        let parsed = parse_legacy_preset_file("CS2", v020).expect("valid v0.2.0 preset");
        assert_eq!(parsed.name, "CS2");
        assert_eq!(parsed.digital_vibrance, 75);

        // __default__.json 同样满足特征白名单
        let default_json = r#"{"name":"__default__","brightness":50,"contrast":50,"gamma":1.0,"digital_vibrance":50,"icc_profile":null}"#;
        assert!(parse_legacy_preset_file("__default__", default_json).is_some());

        // 非预设模块 JSON（任意未来模块文件）直接拒绝
        assert!(parse_legacy_preset_file(
            "feature-flags",
            r#"{"version":1,"flags":{"share":true},"env":"prod"}"#,
        )
        .is_none());
        assert!(parse_legacy_preset_file(
            "future-module-state",
            r#"{"enabled":true,"items":[]}"#,
        )
        .is_none());

        // 带额外未知字段的 JSON 即使包含颜色字段也拒绝
        let with_extra = r#"{"name":"CS2","brightness":50,"contrast":50,"gamma":1.0,"digital_vibrance":50,"extra":1}"#;
        assert!(parse_legacy_preset_file("CS2", with_extra).is_none());

        // 文件名与内部 name 不匹配（如备份/草稿文件）也拒绝
        assert!(parse_legacy_preset_file("CS2-backup", v020).is_none());
    }

    #[test]
    fn migrates_legacy_files_and_keeps_module_json_files() {
        let dir = TempDir::new();
        let mut settings = AppSettings::default();
        settings.autostart = true;
        fs::write(
            dir.0.join("__settings__.json"),
            serde_json::to_string(&settings).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.0.join("CS2.json"),
            r#"{"name":"CS2","brightness":50,"contrast":55,"gamma":1.1,"digital_vibrance":75,"icc_profile":null}"#,
        )
        .unwrap();
        fs::write(
            dir.0.join("__default__.json"),
            serde_json::to_string(&sample_preset(DEFAULT_CONFIG_NAME)).unwrap(),
        )
        .unwrap();
        let flags_json = r#"{"version":1,"flags":{"share":true},"env":"prod"}"#;
        fs::write(dir.0.join("feature-flags.json"), flags_json).unwrap();
        fs::write(dir.0.join("display-color-settings.json"), r#"{"backend":"gdi"}"#).unwrap();
        fs::write(dir.0.join("future-arbitrary-cache.json"), r#"{"foo":"bar"}"#).unwrap();
        // 文件名不匹配的备份文件也不会被误吞
        fs::write(
            dir.0.join("manual-backup.json"),
            serde_json::to_string(&sample_preset("CS2")).unwrap(),
        )
        .unwrap();

        migrate_legacy_files_in(&dir.0).unwrap();

        let app_file = dir.0.join(APP_FILE);
        assert!(app_file.exists());
        let migrated = read_store_from(&app_file).unwrap();
        assert!(migrated.settings.autostart);
        assert_eq!(migrated.default_preset.as_deref(), Some(DEFAULT_CONFIG_NAME));
        assert_eq!(migrated.presets.len(), 2);
        assert!(migrated.presets.iter().any(|p| p.name == "CS2"));
        assert!(migrated.presets.iter().any(|p| p.name == DEFAULT_CONFIG_NAME));
        assert!(!dir.0.join("__settings__.json").exists());
        assert!(!dir.0.join("CS2.json").exists());
        assert!(!dir.0.join("__default__.json").exists());
        assert_eq!(
            fs::read_to_string(dir.0.join("feature-flags.json")).unwrap(),
            flags_json
        );
        assert!(dir.0.join("display-color-settings.json").exists());
        assert!(dir.0.join("future-arbitrary-cache.json").exists());
        assert!(dir.0.join("manual-backup.json").exists());
    }

    #[test]
    fn skips_directory_scan_once_app_json_exists() {
        let dir = TempDir::new();
        let app_file = dir.0.join(APP_FILE);
        write_store_to(&app_file, &AppStore::default()).unwrap();
        fs::write(
            dir.0.join("extra-draft.json"),
            serde_json::to_string(&sample_preset("extra-draft")).unwrap(),
        )
        .unwrap();
        fs::write(
            dir.0.join("feature-flags.json"),
            r#"{"version":1,"flags":{},"env":"prod"}"#,
        )
        .unwrap();

        migrate_legacy_files_in(&dir.0).unwrap();

        let store = read_store_from(&app_file).unwrap();
        assert!(store.presets.is_empty());
        assert!(dir.0.join("extra-draft.json").exists());
        assert!(dir.0.join("feature-flags.json").exists());
    }

    #[test]
    fn fresh_dir_with_only_feature_flags_does_not_create_app_json() {
        let dir = TempDir::new();
        let flags_path = dir.0.join("feature-flags.json");
        let flags_json = r#"{"version":1,"flags":{},"env":"prod"}"#;
        fs::write(&flags_path, flags_json).unwrap();

        migrate_legacy_files_in(&dir.0).unwrap();

        assert!(!dir.0.join(APP_FILE).exists());
        assert_eq!(fs::read_to_string(&flags_path).unwrap(), flags_json);
    }

    #[test]
    fn prunes_orphan_and_duplicate_bindings_while_preserving_valid_and_default() {
        let presets = vec![sample_preset("CS2"), sample_preset("Valorant")];
        let mut settings = AppSettings::default();
        settings.shortcuts = vec![
            ShortcutBinding {
                shortcut: "CommandOrControl+Alt+F2".into(),
                config_name: "三角洲调节".into(),
            },
            ShortcutBinding {
                shortcut: "CommandOrControl+F1".into(),
                config_name: DEFAULT_CONFIG_NAME.into(),
            },
            ShortcutBinding {
                shortcut: "CommandOrControl+F2".into(),
                config_name: "CS2".into(),
            },
            ShortcutBinding {
                shortcut: "commandorcontrol+f2".into(),
                config_name: "Valorant".into(),
            },
            ShortcutBinding {
                shortcut: "CommandOrControl+F3".into(),
                config_name: "CS2".into(),
            },
            ShortcutBinding {
                shortcut: "   ".into(),
                config_name: "Valorant".into(),
            },
        ];
        settings.process_rules = vec![
            ProcessRule {
                id: "ok".into(),
                process_name: "cs2.exe".into(),
                config_name: "CS2".into(),
                enabled: true,
                restore_on_exit: true,
            },
            ProcessRule {
                id: "default-ok".into(),
                process_name: "default.exe".into(),
                config_name: DEFAULT_CONFIG_NAME.into(),
                enabled: true,
                restore_on_exit: true,
            },
            ProcessRule {
                id: "orphan".into(),
                process_name: "old.exe".into(),
                config_name: "已删方案".into(),
                enabled: true,
                restore_on_exit: true,
            },
        ];
        settings.tray_presets = vec![
            "CS2".into(),
            "已删方案".into(),
            DEFAULT_CONFIG_NAME.into(),
            "CS2".into(),
        ];

        let report = prune_orphan_bindings(&mut settings, &presets);

        assert!(report.has_removed());
        assert_eq!(report.removed_shortcuts.len(), 4);
        assert_eq!(report.removed_shortcuts[0].config_name, "三角洲调节");
        assert_eq!(settings.shortcuts.len(), 2);
        assert_eq!(settings.shortcuts[0].config_name, DEFAULT_CONFIG_NAME);
        assert_eq!(settings.shortcuts[1].config_name, "CS2");
        assert_eq!(report.removed_process_rules, 1);
        assert_eq!(settings.process_rules.len(), 2);
        assert_eq!(report.removed_tray_presets, 3);
        assert_eq!(settings.tray_presets, vec!["CS2".to_string()]);
    }
}
