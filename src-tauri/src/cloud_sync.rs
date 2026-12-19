//! Cloud sync transport (v2 protocol) + Rust-side debounced auto-sync engine.
//! Account tokens and ICC bytes never cross public IPC.
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::stream::{self, StreamExt};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use tauri::Emitter;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

use crate::{
    auth::SyncAuthorization,
    cloud_sync_files,
    cloud_sync_model::{self, LocalScan, SyncManifest, SyncSnapshot},
    config, icc,
};

const WORKER_CONCURRENCY: usize = 4;
const AUTO_SYNC_DEBOUNCE: Duration = Duration::from_secs(8);
const AUTO_SYNC_MAX_WAIT: Duration = Duration::from_secs(30);
const AUTO_SYNC_RETRY_DELAYS: [Duration; 2] = [Duration::from_secs(15), Duration::from_secs(60)];
const REMOTE_CHECK_DEDUP_WINDOW: Duration = Duration::from_secs(5);
const MAX_RESTORE_BACKUPS: usize = 5;
const AUTO_STATE_EVENT: &str = "cloud-sync-auto-state";

fn ensure_cloud_sync_enabled() -> Result<(), String> {
    if crate::features::cloud_sync_enabled() {
        Ok(())
    } else {
        Err("云同步功能暂未开放，请稍后再试".into())
    }
}

static RUNNING: AtomicBool = AtomicBool::new(false);
static PREVIEW_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static CURSOR_LOCK: Mutex<()> = Mutex::new(());
static APP_HANDLE: OnceLock<tauri::AppHandle> = OnceLock::new();
static AUTO_SYNC: OnceLock<Mutex<AutoSyncRuntime>> = OnceLock::new();

struct Operation;
impl Operation {
    fn begin() -> Result<Self, String> {
        RUNNING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| "云同步操作正在进行，请等待完成".into())
    }
}
impl Drop for Operation {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::Release);
    }
}

struct AutoSyncRuntime {
    epoch: u64,
    flight_id: u64,
    pending_handle: Option<tauri::async_runtime::JoinHandle<()>>,
    in_flight: bool,
    dirty_while_syncing: bool,
    first_dirty_at: Option<Instant>,
    last_remote_check: Option<(String, Instant)>,
    owner_key: Option<String>,
    phase: String,
    message: Option<String>,
    remote_update_available: bool,
    remote_revision: Option<u64>,
    divergence: Option<SyncDivergence>,
}

impl Default for AutoSyncRuntime {
    fn default() -> Self {
        Self {
            epoch: 0,
            flight_id: 0,
            pending_handle: None,
            in_flight: false,
            dirty_while_syncing: false,
            first_dirty_at: None,
            last_remote_check: None,
            owner_key: None,
            phase: "idle".into(),
            message: None,
            remote_update_available: false,
            remote_revision: None,
            divergence: None,
        }
    }
}

struct InFlightGuard {
    flight_id: u64,
}
impl Drop for InFlightGuard {
    fn drop(&mut self) {
        if let Ok(mut rt) = auto_runtime().lock() {
            if rt.flight_id == self.flight_id {
                rt.in_flight = false;
            }
        }
    }
}

fn auto_runtime() -> &'static Mutex<AutoSyncRuntime> {
    AUTO_SYNC.get_or_init(|| Mutex::new(AutoSyncRuntime::default()))
}

pub fn init(app: tauri::AppHandle) {
    let _ = APP_HANDLE.set(app);
}

/// Cancel any pending debounce timer or retry loop when auth/env changes or app exits.
pub fn cancel_auto_sync() {
    if let Ok(mut rt) = auto_runtime().lock() {
        rt.epoch = rt.epoch.wrapping_add(1);
        if let Some(handle) = rt.pending_handle.take() {
            handle.abort();
        }
        rt.dirty_while_syncing = false;
        rt.first_dirty_at = None;
        rt.last_remote_check = None;
        rt.owner_key = None;
        rt.phase = "idle".into();
        rt.message = None;
        rt.remote_update_available = false;
        rt.remote_revision = None;
        rt.divergence = None;
    }
}

/// Called by local config/ICC writers after persisting a change.
pub fn notify_local_change() {
    if !crate::features::cloud_sync_enabled() {
        return;
    }
    let Some(app) = APP_HANDLE.get().cloned() else {
        return;
    };
    let Some(owner_key) = crate::auth::current_owner_key() else {
        return;
    };
    let (auto_enabled, _) = resolve_account_sync_prefs(Some(&owner_key));
    if !auto_enabled {
        return;
    }
    schedule_auto_sync_with_delay(app, None);
}

/// Called after a user session becomes active (login, OAuth sign-in, or startup
/// session restore). Checks whether local data diverges from the cloud backup
/// WITHOUT ever silently overwriting cloud or local data — if a mismatch is
/// found, pauses auto-sync and surfaces a non-blocking choice to the user.
pub fn notify_session_ready() {
    if !crate::features::cloud_sync_enabled() {
        return;
    }
    let Some(app) = APP_HANDLE.get().cloned() else {
        return;
    };
    spawn_check_divergence(app, Duration::from_millis(800), false);
}

fn divergence_message(reason: &str) -> &'static str {
    match reason {
        "remote_newer" => "其他设备更新了云端数据，已暂停自动同步。请选择从云端恢复或以本机为准同步",
        "local_changed" => "检测到本机配置与云端不一致，已暂停自动同步。为防误覆盖，请选择从云端恢复或以本机为准同步",
        _ => "云端已有同步记录，请选择从云端恢复或以本机为准同步",
    }
}

fn classify_divergence(
    status: &SyncStatus,
    cursor: Option<&SyncCursor>,
    include_automation: bool,
    core_fp: &str,
    full_fp: &str,
    local_preset_count: usize,
    local_icc_count: usize,
) -> Option<SyncDivergence> {
    if status.revision == 0 {
        return None;
    }
    let reason = match cursor.filter(|c| c.has_baseline()) {
        None => "unaligned_new_device",
        Some(c) if c.synced_revision != status.revision => "remote_newer",
        Some(c)
            if (!core_fp.is_empty() || !full_fp.is_empty())
                && !c.matches_fingerprint(include_automation, core_fp, full_fp) =>
        {
            "local_changed"
        }
        Some(_) => return None,
    };
    Some(SyncDivergence {
        reason: reason.to_string(),
        local_preset_count,
        local_icc_count,
        remote_revision: status.revision,
        remote_preset_count: status.preset_count,
        remote_icc_count: status.icc_count,
        remote_updated_at: status.updated_at.clone(),
    })
}

fn apply_divergence_state(
    app: &tauri::AppHandle,
    owner_key: &str,
    status: &SyncStatus,
    divergence: Option<SyncDivergence>,
) {
    let (auto_enabled, _) = resolve_account_sync_prefs(Some(owner_key));
    let mut should_emit = true;
    if let Ok(mut rt) = auto_runtime().lock() {
        rt.owner_key = Some(owner_key.to_string());
        rt.remote_revision = Some(status.revision);
        rt.last_remote_check = Some((owner_key.to_string(), Instant::now()));
        match divergence {
            Some(div) => {
                // If an in-app debounced push is already queued or running against the
                // same remote revision, local != cursor is expected and NOT an offline divergence.
                if div.reason == "local_changed" && (rt.in_flight || rt.phase == "pending") {
                    should_emit = false;
                } else {
                    rt.remote_update_available = div.reason != "local_changed";
                    if auto_enabled && !rt.in_flight {
                        if let Some(handle) = rt.pending_handle.take() {
                            handle.abort();
                            rt.epoch = rt.epoch.wrapping_add(1);
                        }
                        rt.phase = "paused_conflict".into();
                        rt.message = Some(divergence_message(&div.reason).into());
                    }
                    rt.divergence = Some(div);
                }
            }
            None => {
                rt.remote_update_available = false;
                rt.divergence = None;
                if rt.phase == "paused_conflict" {
                    rt.phase = if auto_enabled {
                        "synced".into()
                    } else {
                        "disabled".into()
                    };
                    rt.message = None;
                }
            }
        }
    }
    if should_emit {
        emit_auto_state_sync(app, Some(owner_key));
    }
}

fn manifest_fingerprints(manifest: &SyncManifest) -> (String, String) {
    let full_fp = manifest_fingerprint(manifest, true);
    let mut core = manifest.clone();
    core.process_rules.clear();
    core.shortcuts.clear();
    let core_fp = manifest_fingerprint(&core, false);
    (core_fp, full_fp)
}

async fn compute_local_fingerprints() -> Option<(String, String, usize, usize)> {
    let local = scan_async().await.ok()?;
    let preset_count = local.manifest.presets.len();
    let icc_count = local.manifest.icc_files.len();
    let (core_fp, full_fp) = manifest_fingerprints(&local.manifest);
    Some((core_fp, full_fp, preset_count, icc_count))
}

fn spawn_check_divergence(app: tauri::AppHandle, settle_delay: Duration, force: bool) {
    if !crate::features::cloud_sync_enabled() {
        return;
    }
    let start_epoch = match auto_runtime().lock() {
        Ok(rt) => {
            if rt.in_flight || rt.phase == "pending" {
                return;
            }
            rt.epoch
        }
        Err(_) => return,
    };

    tauri::async_runtime::spawn(async move {
        if !settle_delay.is_zero() {
            tokio::time::sleep(settle_delay).await;
        }
        if !crate::features::cloud_sync_enabled() {
            return;
        }
        let auth = match SyncAuthorization::capture().await {
            Ok(a) => a,
            Err(_) => return,
        };
        let owner_key = auth.owner_key();
        if !force {
            let recently_checked = auto_runtime()
                .lock()
                .ok()
                .and_then(|rt| rt.last_remote_check.clone())
                .is_some_and(|(last_owner, checked_at)| {
                    last_owner == owner_key && checked_at.elapsed() < REMOTE_CHECK_DEDUP_WINDOW
                });
            if recently_checked {
                return;
            }
        }
        let status: SyncStatus = match auth
            .request_json(&app, Method::GET, "/api/market/sync/status", None)
            .await
        {
            Ok(s) => s,
            Err(_) => return,
        };
        let Some((core_fp, full_fp, local_presets, local_iccs)) =
            compute_local_fingerprints().await
        else {
            return;
        };
        let still_valid = auto_runtime()
            .lock()
            .map(|rt| rt.epoch == start_epoch && !rt.in_flight && rt.phase != "pending")
            .unwrap_or(false);
        if !still_valid {
            return;
        }
        let (_, include_automation) = resolve_account_sync_prefs(Some(&owner_key));
        let cursor = read_cursor(&owner_key);
        let divergence = classify_divergence(
            &status,
            cursor.as_ref(),
            include_automation,
            &core_fp,
            &full_fp,
            local_presets,
            local_iccs,
        );
        apply_divergence_state(&app, &owner_key, &status, divergence);
    });
}

fn schedule_auto_sync_with_delay(app: tauri::AppHandle, override_delay: Option<Duration>) {
    let (my_epoch, delay) = {
        let Ok(mut rt) = auto_runtime().lock() else {
            return;
        };
        if rt.phase == "paused_conflict" {
            return;
        }
        // Never abort an active HTTP push/commit mid-flight; instead remember the
        // local change and re-schedule immediately once the current push commits.
        if rt.in_flight {
            rt.dirty_while_syncing = true;
            return;
        }
        rt.epoch = rt.epoch.wrapping_add(1);
        if let Some(handle) = rt.pending_handle.take() {
            handle.abort();
        }
        let delay = if let Some(d) = override_delay {
            d
        } else {
            let first = rt.first_dirty_at.get_or_insert_with(Instant::now);
            let elapsed = first.elapsed();
            if elapsed >= AUTO_SYNC_MAX_WAIT {
                Duration::from_millis(500)
            } else {
                AUTO_SYNC_DEBOUNCE.min(AUTO_SYNC_MAX_WAIT.saturating_sub(elapsed))
            }
        };
        rt.phase = "pending".into();
        rt.message = None;
        (rt.epoch, delay)
    };

    emit_auto_state_sync(&app, None);

    let app_for_task = app.clone();
    let handle = tauri::async_runtime::spawn(async move {
        tokio::time::sleep(delay).await;
        run_auto_sync_cycle(app_for_task, my_epoch).await;
    });
    if let Ok(mut rt) = auto_runtime().lock() {
        if rt.epoch == my_epoch && !rt.in_flight {
            rt.pending_handle = Some(handle);
        } else {
            handle.abort();
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct SyncCursor {
    #[serde(default)]
    synced_revision: u64,
    #[serde(default)]
    synced_local_version: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    synced_core_version: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    synced_full_version: String,
    #[serde(default)]
    synced_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    auto_sync_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    include_automation: Option<bool>,
}

impl SyncCursor {
    fn has_baseline(&self) -> bool {
        self.synced_revision > 0 || !self.synced_at.is_empty()
    }

    fn matches_fingerprint(&self, include_automation: bool, core_fp: &str, full_fp: &str) -> bool {
        if include_automation {
            if !self.synced_full_version.is_empty() {
                return !full_fp.is_empty() && self.synced_full_version == full_fp;
            }
            !full_fp.is_empty() && self.synced_local_version == full_fp
        } else {
            if !self.synced_core_version.is_empty() {
                return !core_fp.is_empty() && self.synced_core_version == core_fp;
            }
            !core_fp.is_empty() && self.synced_local_version == core_fp
        }
    }

    fn set_baseline(
        &mut self,
        revision: u64,
        include_automation: bool,
        core_fp: String,
        full_fp: String,
        synced_at: String,
    ) {
        self.synced_revision = revision;
        self.synced_at = synced_at;
        self.synced_core_version = core_fp.clone();
        if include_automation {
            self.synced_full_version = full_fp.clone();
            self.synced_local_version = full_fp;
        } else {
            self.synced_full_version.clear();
            self.synced_local_version = core_fp;
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SyncDivergence {
    /// "remote_newer" | "local_changed" | "unaligned_new_device"
    pub reason: String,
    pub local_preset_count: usize,
    pub local_icc_count: usize,
    pub remote_revision: u64,
    pub remote_preset_count: usize,
    pub remote_icc_count: usize,
    pub remote_updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutoSyncState {
    pub enabled: bool,
    pub include_automation: bool,
    /// "disabled" | "idle" | "pending" | "syncing" | "synced" | "paused_conflict" | "paused_invalid" | "error"
    pub phase: String,
    pub message: Option<String>,
    pub last_synced_revision: Option<u64>,
    pub last_synced_at: Option<String>,
    pub remote_update_available: bool,
    pub remote_revision: Option<u64>,
    pub divergence: Option<SyncDivergence>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreview {
    local_version: String,
    preset_count: usize,
    icc_count: usize,
    unique_icc_count: usize,
    total_bytes: usize,
    warnings: Vec<String>,
    can_upload: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    revision: u64,
    updated_at: Option<String>,
    preset_count: usize,
    icc_count: usize,
    #[serde(default)]
    shortcut_count: usize,
    #[serde(default)]
    process_rule_count: usize,
}

impl From<&SyncSnapshot> for SyncStatus {
    fn from(snapshot: &SyncSnapshot) -> Self {
        Self {
            revision: snapshot.revision,
            updated_at: snapshot.updated_at.clone(),
            preset_count: snapshot
                .manifest
                .as_ref()
                .map(|m| m.presets.len())
                .unwrap_or(0),
            icc_count: snapshot
                .manifest
                .as_ref()
                .map(|m| m.icc_files.len())
                .unwrap_or(0),
            shortcut_count: snapshot
                .manifest
                .as_ref()
                .map(|m| m.shortcuts.len())
                .unwrap_or(0),
            process_rule_count: snapshot
                .manifest
                .as_ref()
                .map(|m| m.process_rules.len())
                .unwrap_or(0),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncUploadResult {
    #[serde(flatten)]
    status: SyncStatus,
    uploaded_files: usize,
    reused_files: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRestoreResult {
    restored_presets: usize,
    installed_files: usize,
    reused_files: usize,
    warnings: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PushResponse {
    status: String,
    snapshot: Option<SyncSnapshot>,
    upload_id: Option<String>,
    gateway_url: Option<String>,
    #[serde(default)]
    actions: Vec<UploadAction>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadAction {
    sha256: String,
    size_bytes: usize,
    action: String,
    token: String,
    nonce: Option<String>,
}

#[derive(Deserialize)]
struct Receipt {
    sha256: String,
    receipt: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DownloadTokensResponse {
    gateway_url: String,
    tokens: HashMap<String, String>,
}

fn now_rfc3339() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_default()
}

fn cursor_file_path() -> Result<std::path::PathBuf, String> {
    Ok(config::get_config_dir()?.join("cloud-sync-cursor.json"))
}

fn read_cursor(owner_key: &str) -> Option<SyncCursor> {
    let _guard = CURSOR_LOCK.lock().ok()?;
    let path = cursor_file_path().ok()?;
    let content = std::fs::read_to_string(path).ok()?;
    let map: HashMap<String, SyncCursor> = serde_json::from_str(&content).ok()?;
    map.get(owner_key).cloned()
}

fn update_cursor(owner_key: &str, edit: impl FnOnce(&mut SyncCursor)) -> Result<(), String> {
    let _guard = CURSOR_LOCK
        .lock()
        .map_err(|_| "同步游标锁不可用".to_string())?;
    let path = cursor_file_path()?;
    let mut map: HashMap<String, SyncCursor> = std::fs::read_to_string(&path)
        .ok()
        .and_then(|c| serde_json::from_str(&c).ok())
        .unwrap_or_default();
    let entry = map.entry(owner_key.to_string()).or_default();
    edit(entry);
    let bytes = serde_json::to_vec_pretty(&map).map_err(|_| "序列化同步游标失败".to_string())?;
    std::fs::write(&path, bytes).map_err(|_| "写入同步游标失败".to_string())?;
    Ok(())
}

fn resolve_prefs_from_cursor(
    cursor: Option<&SyncCursor>,
    legacy_auto_sync: bool,
    legacy_include_automation: bool,
) -> (bool, bool) {
    match cursor {
        Some(c) => {
            let enabled = c.auto_sync_enabled.unwrap_or_else(|| {
                if c.has_baseline() {
                    legacy_auto_sync
                } else {
                    false
                }
            });
            let include_automation = c.include_automation.unwrap_or_else(|| {
                if c.has_baseline() {
                    legacy_include_automation
                } else {
                    true
                }
            });
            (enabled, include_automation)
        }
        None => (false, true),
    }
}

fn resolve_account_sync_prefs(owner_key: Option<&str>) -> (bool, bool) {
    let Some(key) = owner_key else {
        return (false, true);
    };
    let settings = config::get_app_settings().unwrap_or_default();
    let cursor = read_cursor(key);
    resolve_prefs_from_cursor(
        cursor.as_ref(),
        settings.cloud_auto_sync,
        settings.cloud_sync_automation,
    )
}

fn manifest_fingerprint(manifest: &SyncManifest, include_automation: bool) -> String {
    let mut hasher = Sha256::new();
    hasher.update(if include_automation { b"auto:1:" } else { b"auto:0:" });
    if let Ok(encoded) = serde_json::to_vec(manifest) {
        hasher.update(&encoded);
    }
    format!("{:x}", hasher.finalize())
}

fn build_auto_state(owner_key: Option<&str>) -> AutoSyncState {
    let rt_snapshot = auto_runtime().lock().ok().map(|rt| {
        (
            rt.owner_key.clone(),
            rt.phase.clone(),
            rt.message.clone(),
            rt.remote_update_available,
            rt.remote_revision,
            rt.divergence.clone(),
        )
    });
    let effective_owner = owner_key
        .map(String::from)
        .or_else(|| rt_snapshot.as_ref().and_then(|s| s.0.clone()));
    let cursor = effective_owner.as_deref().and_then(read_cursor);
    let settings = config::get_app_settings().unwrap_or_default();
    let (auto_enabled, include_automation) = if effective_owner.is_some() {
        resolve_prefs_from_cursor(
            cursor.as_ref(),
            settings.cloud_auto_sync,
            settings.cloud_sync_automation,
        )
    } else {
        (false, true)
    };
    let (phase, message, remote_update_available, remote_revision, divergence) =
        if let Some((rt_owner, rt_phase, rt_msg, rt_remote, rt_rev, rt_div)) = rt_snapshot {
            let same_owner = match (&effective_owner, &rt_owner) {
                (Some(a), Some(b)) => a == b,
                (_, None) => true,
                (None, Some(_)) => false,
            };
            if same_owner {
                (rt_phase, rt_msg, rt_remote, rt_rev, rt_div)
            } else {
                ("idle".into(), None, false, None, None)
            }
        } else {
            ("idle".into(), None, false, None, None)
        };
    let has_baseline = cursor.as_ref().is_some_and(SyncCursor::has_baseline);
    let final_phase = if !auto_enabled {
        "disabled".into()
    } else if phase == "idle" && has_baseline {
        "synced".into()
    } else {
        phase
    };
    AutoSyncState {
        enabled: auto_enabled,
        include_automation,
        phase: final_phase,
        message: if auto_enabled { message } else { None },
        last_synced_revision: cursor
            .as_ref()
            .filter(|c| c.has_baseline())
            .map(|c| c.synced_revision),
        last_synced_at: cursor
            .filter(SyncCursor::has_baseline)
            .map(|c| c.synced_at),
        remote_update_available,
        remote_revision,
        divergence,
    }
}

fn emit_auto_state_sync(app: &tauri::AppHandle, owner_key: Option<&str>) {
    let state = build_auto_state(owner_key);
    let _ = app.emit(AUTO_STATE_EVENT, &state);
}

fn network_client() -> Result<reqwest::Client, String> {
    crate::server_env::http_client_builder()
        .connect_timeout(Duration::from_secs(8))
        .timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法创建 ICC 传输连接".into())
}

fn gateway_url(base: &str, hash: &str, prove: bool) -> Result<reqwest::Url, String> {
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err("云端返回的 ICC 内容标识无效".into());
    }
    let mut base = reqwest::Url::parse(base).map_err(|_| "ICC 网关地址无效")?;
    let local = cfg!(test) && matches!(base.host_str(), Some("127.0.0.1" | "localhost"));
    if (!local
        && (base.scheme() != "https"
            || base.host_str() != Some("icc-upload.xyls.us.kg")
            || base.port().is_some()))
        || !base.username().is_empty()
        || base.password().is_some()
        || base.query().is_some()
        || base.fragment().is_some()
        || !matches!(base.path(), "" | "/")
    {
        return Err("ICC 网关地址不受信任".into());
    }
    base.set_path(&if prove {
        format!("/v1/sync/icc/{hash}/prove")
    } else {
        format!("/v1/sync/icc/{hash}")
    });
    Ok(base)
}

async fn scan_async() -> Result<LocalScan, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let store = config::read_store()?;
        cloud_sync_model::scan_local(&store, &icc::color_dir())
    })
    .await
    .map_err(|_| "扫描本机配置失败".to_string())?
}

fn ensure_local_version(actual: &str, expected: &str) -> Result<(), String> {
    if actual != expected {
        return Err("conflict:本机方案或 ICC 已发生变化，请刷新后再确认".into());
    }
    Ok(())
}

async fn response_bytes(mut response: reqwest::Response, max: usize) -> Result<Vec<u8>, String> {
    let status = response.status();
    if response.content_length().is_some_and(|len| len as usize > max) {
        return Err("ICC 网关响应超过大小限制".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "读取 ICC 传输响应失败")? {
        if bytes.len() + chunk.len() > max {
            return Err("ICC 网关响应超过大小限制".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if !status.is_success() {
        let message = serde_json::from_slice::<serde_json::Value>(&bytes)
            .ok()
            .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(String::from))
            .unwrap_or_else(|| format!("ICC 传输失败（HTTP {}）", status.as_u16()));
        return Err(message);
    }
    Ok(bytes)
}

#[tauri::command]
pub async fn cloud_sync_preview() -> Result<SyncPreview, String> {
    // 只读预览可等待其他扫描或恢复，不应让重开窗口陷入失败状态。
    let _preview = PREVIEW_LOCK.lock().await;
    let local = scan_async().await?;
    Ok(SyncPreview {
        local_version: local.local_version,
        preset_count: local.manifest.presets.len(),
        icc_count: local.manifest.icc_files.len(),
        unique_icc_count: local.bytes_by_sha.len(),
        total_bytes: local.bytes_by_sha.values().map(Vec::len).sum(),
        warnings: local.warnings,
        can_upload: local.can_upload,
    })
}

#[tauri::command]
pub async fn cloud_sync_status(app: tauri::AppHandle) -> Result<SyncStatus, String> {
    ensure_cloud_sync_enabled()?;
    let auth = SyncAuthorization::capture().await?;
    let status: SyncStatus = auth
        .request_json(&app, Method::GET, "/api/market/sync/status", None)
        .await?;
    let owner_key = auth.owner_key();
    let (_, include_automation) = resolve_account_sync_prefs(Some(&owner_key));
    let cursor = read_cursor(&owner_key);
    let divergence = if let Some((core_fp, full_fp, local_presets, local_iccs)) =
        compute_local_fingerprints().await
    {
        classify_divergence(
            &status,
            cursor.as_ref(),
            include_automation,
            &core_fp,
            &full_fp,
            local_presets,
            local_iccs,
        )
    } else {
        classify_divergence(
            &status,
            cursor.as_ref(),
            include_automation,
            "",
            "",
            0,
            0,
        )
    };
    apply_divergence_state(&app, &owner_key, &status, divergence);
    Ok(status)
}

#[tauri::command]
pub async fn cloud_sync_check_remote(app: tauri::AppHandle) -> Result<SyncStatus, String> {
    cloud_sync_status(app).await
}

#[tauri::command]
pub async fn cloud_sync_get_auto_state() -> Result<AutoSyncState, String> {
    let owner = SyncAuthorization::capture()
        .await
        .ok()
        .map(|a| a.owner_key());
    Ok(build_auto_state(owner.as_deref()))
}

#[tauri::command]
pub async fn cloud_sync_set_auto_config(
    app: tauri::AppHandle,
    enabled: bool,
    include_automation: bool,
) -> Result<AutoSyncState, String> {
    if enabled {
        ensure_cloud_sync_enabled()?;
    }
    let mut owner_key: Option<String> = SyncAuthorization::capture()
        .await
        .ok()
        .map(|a| a.owner_key());
    let (prev_enabled, prev_include_automation) =
        resolve_account_sync_prefs(owner_key.as_deref());

    if enabled {
        let auth = SyncAuthorization::capture().await?;
        let key = auth.owner_key();
        owner_key = Some(key.clone());

        // Turning auto-sync from OFF -> ON requires checking baseline alignment so
        // a fresh PC or offline-edited machine cannot silently overwrite cloud data.
        if !prev_enabled {
            let status: SyncStatus = auth
                .request_json(&app, Method::GET, "/api/market/sync/status", None)
                .await?;
            let cursor = read_cursor(&key);
            let divergence = if let Some((core_fp, full_fp, local_presets, local_iccs)) =
                compute_local_fingerprints().await
            {
                classify_divergence(
                    &status,
                    cursor.as_ref(),
                    include_automation,
                    &core_fp,
                    &full_fp,
                    local_presets,
                    local_iccs,
                )
            } else {
                classify_divergence(
                    &status,
                    cursor.as_ref(),
                    include_automation,
                    "",
                    "",
                    0,
                    0,
                )
            };
            if let Some(div) = divergence {
                apply_divergence_state(&app, &key, &status, Some(div));
                return Err(
                    "alignment_required:本机配置与云端存在差异，为避免误覆盖，请先点击下方「从云端恢复」或「手动备份到云端」完成一次对齐后，再开启自动云同步"
                        .to_string(),
                );
            }
        }
    }

    if let Some(ref key) = owner_key {
        update_cursor(key, |cursor| {
            cursor.auto_sync_enabled = Some(enabled);
            cursor.include_automation = Some(include_automation);
        })?;
    }
    let _ = config::update_app_settings(|settings, _| {
        settings.cloud_auto_sync = enabled;
        settings.cloud_sync_automation = include_automation;
        Ok(())
    });

    if !enabled {
        if let Ok(mut rt) = auto_runtime().lock() {
            rt.epoch = rt.epoch.wrapping_add(1);
            if let Some(handle) = rt.pending_handle.take() {
                handle.abort();
            }
            // Do not clear rt.in_flight while an active HTTP push is still finishing;
            // InFlightGuard clears it safely on exit.
            rt.dirty_while_syncing = false;
            rt.first_dirty_at = None;
            rt.phase = "disabled".into();
            rt.message = None;
        }
        emit_auto_state_sync(&app, owner_key.as_deref());
    } else {
        if let Ok(mut rt) = auto_runtime().lock() {
            rt.owner_key = owner_key.clone();
            if rt.phase == "disabled" || rt.phase == "paused_conflict" || rt.phase == "error" {
                rt.phase = "idle".into();
                rt.message = None;
            }
        }
        // Trigger a quick sync pass if newly enabled or automation scope expanded.
        if !prev_enabled || (!prev_include_automation && include_automation) {
            schedule_auto_sync_with_delay(app.clone(), Some(Duration::from_secs(1)));
        } else {
            emit_auto_state_sync(&app, owner_key.as_deref());
        }
    }

    Ok(build_auto_state(owner_key.as_deref()))
}

#[tauri::command]
pub async fn cloud_sync_upload(
    app: tauri::AppHandle,
    base_revision: u64,
    expected_local_version: String,
    include_automation: bool,
) -> Result<SyncUploadResult, String> {
    ensure_cloud_sync_enabled()?;
    let _operation = Operation::begin()?;
    let auth = SyncAuthorization::capture().await?;
    let local = scan_async().await?;
    ensure_local_version(&local.local_version, &expected_local_version)?;
    let (result, core_fp, full_fp) = execute_push(
        &app,
        &auth,
        base_revision,
        local,
        Some(&expected_local_version),
        include_automation,
    )
    .await?;

    let owner_key = auth.owner_key();
    let synced_at = result
        .status
        .updated_at
        .clone()
        .unwrap_or_else(now_rfc3339);
    let _ = update_cursor(&owner_key, |cursor| {
        cursor.set_baseline(
            result.status.revision,
            include_automation,
            core_fp,
            full_fp,
            synced_at,
        );
    });
    if let Ok(mut rt) = auto_runtime().lock() {
        if let Some(handle) = rt.pending_handle.take() {
            handle.abort();
        }
        rt.first_dirty_at = None;
        rt.owner_key = Some(owner_key.clone());
        rt.phase = "synced".into();
        rt.message = None;
        rt.remote_update_available = false;
        rt.remote_revision = Some(result.status.revision);
        rt.divergence = None;
        rt.last_remote_check = Some((owner_key.clone(), Instant::now()));
    }
    emit_auto_state_sync(&app, Some(&owner_key));
    Ok(result)
}

async fn execute_push(
    app: &tauri::AppHandle,
    auth: &SyncAuthorization,
    base_revision: u64,
    mut local: LocalScan,
    expected_local_version: Option<&str>,
    include_automation: bool,
) -> Result<(SyncUploadResult, String, String), String> {
    if !local.can_upload {
        return Err("本机存在无法同步的方案或 ICC，请查看本机检查提示".into());
    }
    let (core_fp, full_fp) = manifest_fingerprints(&local.manifest);
    if !include_automation {
        local.manifest.process_rules.clear();
        local.manifest.shortcuts.clear();
    }
    cloud_sync_model::validate_manifest(&local.manifest)?;

    let pushed: PushResponse = auth
        .request_json(
            app,
            Method::POST,
            "/api/market/sync/push",
            Some(&json!({
                "baseRevision": base_revision,
                "manifest": local.manifest,
                "syncAutomation": include_automation
            })),
        )
        .await?;

    let (snapshot, uploaded_files) = match pushed.status.as_str() {
        "committed" => {
            let snapshot = pushed
                .snapshot
                .ok_or_else(|| "云端快速同步响应缺少快照数据".to_string())?;
            (snapshot, 0usize)
        }
        "upload_required" => {
            let upload_id = pushed
                .upload_id
                .filter(|id| !id.is_empty())
                .ok_or_else(|| "云端上传计划缺少 uploadId".to_string())?;
            let gw = pushed
                .gateway_url
                .filter(|u| !u.is_empty())
                .ok_or_else(|| "云端上传计划缺少网关地址".to_string())?;
            if pushed.actions.len() > local.bytes_by_sha.len() {
                return Err("云端上传计划无效".into());
            }
            let (receipts, uploaded) =
                execute_actions(&gw, &pushed.actions, &local.bytes_by_sha, auth).await?;
            auth.with_current(|| Ok(()))?;
            if let Some(expected) = expected_local_version {
                ensure_local_version(&scan_async().await?.local_version, expected)?;
            }
            let snapshot: SyncSnapshot = auth
                .request_json(
                    app,
                    Method::POST,
                    "/api/market/sync/commit",
                    Some(&json!({ "uploadId": upload_id, "receipts": receipts })),
                )
                .await?;
            (snapshot, uploaded)
        }
        _ => return Err("云端返回未知同步状态".into()),
    };

    let result = SyncUploadResult {
        status: SyncStatus::from(&snapshot),
        uploaded_files,
        reused_files: local.bytes_by_sha.len().saturating_sub(uploaded_files),
    };
    Ok((result, core_fp, full_fp))
}

async fn execute_actions(
    gateway_base: &str,
    actions: &[UploadAction],
    bytes: &HashMap<String, Vec<u8>>,
    auth: &SyncAuthorization,
) -> Result<(Vec<String>, usize), String> {
    let client = network_client()?;
    let mut handled = HashSet::new();
    let mut jobs = Vec::with_capacity(actions.len());
    for action in actions {
        let data = bytes
            .get(&action.sha256)
            .ok_or("云端上传计划引用未知 ICC")?;
        if action.size_bytes != data.len() || !handled.insert(action.sha256.clone()) {
            return Err("云端上传计划大小或文件重复".into());
        }
        let prove = match action.action.as_str() {
            "prove" => true,
            "upload" => false,
            _ => return Err("云端返回未知 ICC 操作".into()),
        };
        let url = gateway_url(gateway_base, &action.sha256, prove)?;
        jobs.push((action.clone(), url, prove, data.clone()));
    }

    let auth = Arc::new(auth.clone());
    let results: Vec<Result<(String, bool), String>> = stream::iter(jobs)
        .map(|(action, url, prove, data)| {
            let client = client.clone();
            let auth = Arc::clone(&auth);
            async move {
                auth.with_current(|| Ok(()))?;
                let request = client.post(url).bearer_auth(&action.token);
                let request = if prove {
                    let nonce = action
                        .nonce
                        .as_deref()
                        .filter(|n| !n.is_empty() && n.len() <= 256)
                        .ok_or("ICC 持有证明缺少验证值")?;
                    let mut proof = Sha256::new();
                    proof.update(nonce.as_bytes());
                    proof.update(&data);
                    request.json(&json!({ "proof": format!("{:x}", proof.finalize()) }))
                } else {
                    request
                        .header("Content-Type", "application/vnd.iccprofile")
                        .body(data)
                };
                let response = request.send().await.map_err(|_| "ICC 上传连接失败")?;
                let response: Receipt =
                    serde_json::from_slice(&response_bytes(response, 8192).await?)
                        .map_err(|_| "ICC 上传回执格式无效")?;
                if response.sha256 != action.sha256 || response.receipt.is_empty() {
                    return Err("ICC 上传回执不匹配".into());
                }
                Ok((response.receipt, !prove))
            }
        })
        .buffer_unordered(WORKER_CONCURRENCY)
        .collect()
        .await;

    let mut receipts = Vec::with_capacity(results.len());
    let mut uploaded_files = 0usize;
    for item in results {
        let (receipt, was_upload) = item?;
        if was_upload {
            uploaded_files += 1;
        }
        receipts.push(receipt);
    }
    auth.with_current(|| Ok(()))?;
    Ok((receipts, uploaded_files))
}

async fn run_auto_sync_cycle(app: tauri::AppHandle, my_epoch: u64) {
    if !crate::features::cloud_sync_enabled() {
        return;
    }
    let check_epoch = || {
        auto_runtime()
            .lock()
            .map(|rt| rt.epoch == my_epoch)
            .unwrap_or(false)
    };
    if !check_epoch() {
        return;
    }

    for attempt in 0..=AUTO_SYNC_RETRY_DELAYS.len() {
        if !crate::features::cloud_sync_enabled() || !check_epoch() {
            return;
        }
        let auth = match SyncAuthorization::capture().await {
            Ok(a) => a,
            Err(_) => {
                // Not logged in; stay idle quietly.
                if let Ok(mut rt) = auto_runtime().lock() {
                    if rt.epoch == my_epoch {
                        rt.first_dirty_at = None;
                        rt.phase = "idle".into();
                        rt.message = None;
                    }
                }
                emit_auto_state_sync(&app, None);
                return;
            }
        };
        let owner_key = auth.owner_key();
        let (auto_enabled, include_automation) = resolve_account_sync_prefs(Some(&owner_key));
        if !auto_enabled {
            return;
        }
        let operation = match Operation::begin() {
            Ok(op) => op,
            Err(_) => {
                // Manual sync is currently running; defer once cleanly.
                schedule_auto_sync_with_delay(app, Some(AUTO_SYNC_DEBOUNCE));
                return;
            }
        };

        // Mark in-flight and detach pending_handle so edits made while uploading
        // queue a follow-up sync instead of aborting this active HTTP request.
        let flight_id = {
            let Ok(mut rt) = auto_runtime().lock() else {
                return;
            };
            if rt.epoch != my_epoch {
                return;
            }
            rt.pending_handle = None;
            rt.flight_id = rt.flight_id.wrapping_add(1);
            rt.in_flight = true;
            rt.dirty_while_syncing = false;
            rt.owner_key = Some(owner_key.clone());
            rt.phase = "syncing".into();
            rt.message = None;
            rt.flight_id
        };
        let in_flight_guard = InFlightGuard { flight_id };
        emit_auto_state_sync(&app, Some(&owner_key));

        let outcome: Result<Option<(SyncUploadResult, String, String)>, String> = async {
            let local = scan_async().await?;
            if !local.can_upload {
                return Err("local_invalid:本机部分 ICC 文件缺失或异常，已暂停自动同步，请查看下方提示".into());
            }
            let (core_fp, full_fp) = manifest_fingerprints(&local.manifest);
            let mut candidate = local.manifest.clone();
            if !include_automation {
                candidate.process_rules.clear();
                candidate.shortcuts.clear();
            }
            cloud_sync_model::validate_manifest(&candidate)
                .map_err(|e| format!("local_invalid:{e}"))?;

            let cursor = read_cursor(&owner_key);
            let base_revision = match cursor.as_ref().filter(|c| c.has_baseline()) {
                Some(c) => {
                    if c.matches_fingerprint(include_automation, &core_fp, &full_fp) {
                        // Nothing effective changed since last sync -> 0 network requests!
                        return Ok(None);
                    }
                    c.synced_revision
                }
                None => {
                    let status: SyncStatus = auth
                        .request_json(&app, Method::GET, "/api/market/sync/status", None)
                        .await?;
                    if status.revision > 0 {
                        return Err("conflict:云端已有同步记录，请先点击下方「从云端恢复」或「手动备份到云端」".into());
                    }
                    0
                }
            };

            let (result, pushed_core_fp, pushed_full_fp) =
                execute_push(&app, &auth, base_revision, local, None, include_automation).await?;
            Ok(Some((result, pushed_core_fp, pushed_full_fp)))
        }
        .await;

        drop(operation);
        drop(in_flight_guard);

        // Even if the user toggled auto-sync OFF while an upload was already
        // committing on the server, persist the committed baseline cursor so the
        // client never loses track of the new server revision.
        if let Ok(Some((ref result, ref core_fp, ref full_fp))) = outcome {
            if auth.with_current(|| Ok(())).is_ok() {
                let synced_at = result
                    .status
                    .updated_at
                    .clone()
                    .unwrap_or_else(now_rfc3339);
                let _ = update_cursor(&owner_key, |cursor| {
                    cursor.set_baseline(
                        result.status.revision,
                        include_automation,
                        core_fp.clone(),
                        full_fp.clone(),
                        synced_at,
                    );
                });
            }
        }

        if !check_epoch() {
            if matches!(outcome, Ok(Some(_))) && auth.with_current(|| Ok(())).is_ok() {
                emit_auto_state_sync(&app, Some(&owner_key));
            }
            return;
        }

        match outcome {
            Ok(None) => {
                let mut reschedule = false;
                if let Ok(mut rt) = auto_runtime().lock() {
                    if rt.epoch == my_epoch {
                        rt.first_dirty_at = None;
                        rt.pending_handle = None;
                        rt.phase = "synced".into();
                        rt.message = None;
                        reschedule = rt.dirty_while_syncing;
                        rt.dirty_while_syncing = false;
                    }
                }
                emit_auto_state_sync(&app, Some(&owner_key));
                if reschedule {
                    schedule_auto_sync_with_delay(app, None);
                }
                return;
            }
            Ok(Some((result, _, _))) => {
                let mut reschedule = false;
                if let Ok(mut rt) = auto_runtime().lock() {
                    if rt.epoch == my_epoch {
                        rt.first_dirty_at = None;
                        rt.pending_handle = None;
                        rt.phase = "synced".into();
                        rt.message = None;
                        rt.remote_update_available = false;
                        rt.remote_revision = Some(result.status.revision);
                        rt.divergence = None;
                        rt.last_remote_check = Some((owner_key.clone(), Instant::now()));
                        reschedule = rt.dirty_while_syncing;
                        rt.dirty_while_syncing = false;
                    }
                }
                emit_auto_state_sync(&app, Some(&owner_key));
                if reschedule {
                    schedule_auto_sync_with_delay(app, None);
                }
                return;
            }
            Err(err) if err.starts_with("conflict:") => {
                let custom = err.trim_start_matches("conflict:").trim();
                let msg = if custom.is_empty() {
                    "其他设备更新了云端数据，已暂停自动同步。请先在下方选择恢复或上传".to_string()
                } else {
                    custom.to_string()
                };
                if let Ok(mut rt) = auto_runtime().lock() {
                    if rt.epoch == my_epoch {
                        rt.first_dirty_at = None;
                        rt.pending_handle = None;
                        rt.dirty_while_syncing = false;
                        rt.phase = "paused_conflict".into();
                        rt.message = Some(msg);
                        rt.remote_update_available = true;
                    }
                }
                emit_auto_state_sync(&app, Some(&owner_key));
                spawn_check_divergence(app, Duration::ZERO, true);
                return;
            }
            Err(err) if err.starts_with("local_invalid:") => {
                let clean = err.trim_start_matches("local_invalid:").trim().to_string();
                if let Ok(mut rt) = auto_runtime().lock() {
                    if rt.epoch == my_epoch {
                        rt.first_dirty_at = None;
                        rt.pending_handle = None;
                        rt.dirty_while_syncing = false;
                        rt.phase = "paused_invalid".into();
                        rt.message = Some(clean);
                    }
                }
                emit_auto_state_sync(&app, Some(&owner_key));
                return;
            }
            Err(err) if err.starts_with("unauthorized:") || err.starts_with("cancelled:") => {
                if let Ok(mut rt) = auto_runtime().lock() {
                    if rt.epoch == my_epoch {
                        rt.first_dirty_at = None;
                        rt.pending_handle = None;
                        rt.dirty_while_syncing = false;
                        rt.phase = "idle".into();
                        rt.message = None;
                    }
                }
                emit_auto_state_sync(&app, None);
                return;
            }
            Err(err) => {
                if attempt < AUTO_SYNC_RETRY_DELAYS.len() {
                    // Release UI from "syncing" while waiting for backoff retry so
                    // buttons stay usable instead of appearing frozen for 15-60s.
                    if let Ok(mut rt) = auto_runtime().lock() {
                        if rt.epoch == my_epoch {
                            rt.phase = "pending".into();
                            rt.message = Some("网络不太稳定，稍后会自动重试…".into());
                        }
                    }
                    emit_auto_state_sync(&app, Some(&owner_key));
                    let wait = AUTO_SYNC_RETRY_DELAYS[attempt];
                    tokio::time::sleep(wait).await;
                    continue;
                }
                let clean = err
                    .split_once(':')
                    .map(|(_, rest)| rest.trim())
                    .unwrap_or(&err)
                    .to_string();
                if let Ok(mut rt) = auto_runtime().lock() {
                    if rt.epoch == my_epoch {
                        rt.first_dirty_at = None;
                        rt.pending_handle = None;
                        rt.dirty_while_syncing = false;
                        rt.phase = "error".into();
                        rt.message = Some(clean);
                    }
                }
                emit_auto_state_sync(&app, Some(&owner_key));
                return;
            }
        }
    }
}

#[tauri::command]
pub async fn cloud_sync_restore(
    app: tauri::AppHandle,
    revision: u64,
    expected_local_version: String,
    include_automation: bool,
) -> Result<SyncRestoreResult, String> {
    ensure_cloud_sync_enabled()?;
    let _operation = Operation::begin()?;
    let auth = SyncAuthorization::capture().await?;
    let snapshot: SyncSnapshot = auth
        .request_json(&app, Method::GET, "/api/market/sync", None)
        .await?;
    if snapshot.revision != revision {
        return Err("conflict:云同步版本已变化，请刷新后重试".into());
    }
    let manifest = snapshot.manifest.ok_or("云端尚无同步数据")?;
    cloud_sync_model::validate_manifest_core(&manifest)?;
    let local = scan_async().await?;
    ensure_local_version(&local.local_version, &expected_local_version)?;

    let mut bytes = HashMap::new();
    let mut missing_files = Vec::new();
    let mut seen_missing = HashSet::new();
    for file in &manifest.icc_files {
        if let Some(existing) = local.bytes_by_sha.get(&file.sha256) {
            bytes.insert(file.sha256.clone(), existing.clone());
            continue;
        }
        if seen_missing.insert(file.sha256.clone()) {
            missing_files.push(file.clone());
        }
    }

    if !missing_files.is_empty() {
        let sha_list: Vec<String> = missing_files.iter().map(|f| f.sha256.clone()).collect();
        let batch: DownloadTokensResponse = auth
            .request_json(
                &app,
                Method::POST,
                "/api/market/sync/download-tokens",
                Some(&json!({ "revision": revision, "sha256s": sha_list })),
            )
            .await?;
        let client = network_client()?;
        let auth_arc = Arc::new(auth.clone());
        let jobs: Result<Vec<_>, String> = missing_files
            .into_iter()
            .map(|file| {
                let token = batch
                    .tokens
                    .get(&file.sha256)
                    .cloned()
                    .ok_or_else(|| format!("缺少 ICC 下载授权：{}", file.name))?;
                let url = gateway_url(&batch.gateway_url, &file.sha256, false)?;
                Ok((file, url, token))
            })
            .collect();
        let downloaded: Vec<Result<(String, Vec<u8>), String>> = stream::iter(jobs?)
            .map(|(file, url, token)| {
                let client = client.clone();
                let auth = Arc::clone(&auth_arc);
                async move {
                    auth.with_current(|| Ok(()))?;
                    let response = client
                        .get(url)
                        .bearer_auth(token)
                        .send()
                        .await
                        .map_err(|_| "下载 ICC 失败")?;
                    let data = response_bytes(response, 2 * 1024 * 1024).await?;
                    if data.len() != file.size_bytes
                        || format!("{:x}", Sha256::digest(&data)) != file.sha256
                    {
                        return Err(format!("ICC 下载完整性校验失败：{}", file.name));
                    }
                    cloud_sync_model::validate_icc_bytes(&data)?;
                    Ok((file.sha256, data))
                }
            })
            .buffer_unordered(WORKER_CONCURRENCY)
            .collect()
            .await;
        for item in downloaded {
            let (sha, data) = item?;
            bytes.insert(sha, data);
        }
    }

    // Lightweight status check (~120 bytes) instead of re-fetching full manifest.
    let latest: SyncStatus = auth
        .request_json(&app, Method::GET, "/api/market/sync/status", None)
        .await?;
    if latest.revision != revision {
        return Err("conflict:下载期间云同步版本已变化，请刷新后重试".into());
    }
    let commit_auth = auth.clone();
    let (mut result, post_core_fp, post_full_fp) = tauri::async_runtime::spawn_blocking(move || {
        let _transaction = config::lock_store()?;
        let _files = icc::lock_icc_files()?;
        commit_auth.with_current(|| {
            commit_restore(
                &manifest,
                bytes,
                &expected_local_version,
                include_automation,
            )
        })
    })
    .await
    .map_err(|_| "本机恢复任务失败".to_string())??;

    let owner_key = auth.owner_key();
    let synced_at = latest.updated_at.clone().unwrap_or_else(now_rfc3339);
    // Record the exact post-restore local fingerprints (including newly assigned
    // process rule IDs) so refreshing immediately afterward reports clean alignment.
    let _ = update_cursor(&owner_key, |cursor| {
        cursor.set_baseline(
            revision,
            include_automation,
            post_core_fp,
            post_full_fp,
            synced_at,
        );
    });
    if let Ok(mut rt) = auto_runtime().lock() {
        if let Some(handle) = rt.pending_handle.take() {
            handle.abort();
        }
        rt.first_dirty_at = None;
        rt.owner_key = Some(owner_key.clone());
        rt.phase = "synced".into();
        rt.message = None;
        rt.remote_update_available = false;
        rt.remote_revision = Some(revision);
        rt.divergence = None;
        rt.last_remote_check = Some((owner_key.clone(), Instant::now()));
    }

    auth.with_current(|| {
        if include_automation {
            result
                .warnings
                .push("恢复的进程规则和快捷键已保存，将在下次启动软件后生效".into());
        }
        if let Err(error) = crate::tray::refresh_tray_menu(app.clone()) {
            result
                .warnings
                .push(format!("方案已恢复，托盘菜单刷新失败：{error}"));
        }
        Ok(())
    })?;
    emit_auto_state_sync(&app, Some(&owner_key));
    Ok(result)
}

fn commit_restore(
    manifest: &SyncManifest,
    bytes: HashMap<String, Vec<u8>>,
    expected: &str,
    automation: bool,
) -> Result<(SyncRestoreResult, String, String), String> {
    let current = config::read_store()?;
    let icc_dir = icc::color_dir();
    let scan = cloud_sync_model::scan_local(&current, &icc_dir)?;
    ensure_local_version(&scan.local_version, expected)?;
    let files = manifest
        .icc_files
        .iter()
        .map(|f| (f.name.clone(), f.sha256.clone()))
        .collect::<Vec<_>>();
    let installed = cloud_sync_files::install_files(&icc_dir, &files, &bytes)?;
    let (merged, summary) =
        cloud_sync_model::merge_manifest(&current, manifest, &installed.names, automation)?;
    let config_dir = config::get_config_dir()?;
    let backup = config_dir.join(format!("before-cloud-restore-{}.json", uuid::Uuid::new_v4()));
    let saved = serde_json::to_vec_pretty(&current).map_err(|_| "保存恢复前备份失败")?;
    use std::io::Write;
    let mut backup_file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&backup)
        .map_err(|_| "无法创建恢复前备份，未修改本机方案")?;
    backup_file
        .write_all(&saved)
        .and_then(|()| backup_file.sync_all())
        .map_err(|_| "恢复前备份写入失败，未修改本机方案")?;
    config::write_store(&merged)?;
    let result = SyncRestoreResult {
        restored_presets: summary.restored_presets,
        installed_files: installed.installed,
        reused_files: installed.reused,
        warnings: summary.warnings,
    };
    installed.commit();
    prune_restore_backups(&config_dir, MAX_RESTORE_BACKUPS);
    let (post_core_fp, post_full_fp) = cloud_sync_model::scan_local(&merged, &icc_dir)
        .map(|post| manifest_fingerprints(&post.manifest))
        .unwrap_or_default();
    Ok((result, post_core_fp, post_full_fp))
}

fn prune_restore_backups(dir: &Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut backups: Vec<(std::time::SystemTime, std::path::PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name();
            let name = name.to_str()?;
            if !name.starts_with("before-cloud-restore-") || !name.ends_with(".json") {
                return None;
            }
            let modified = entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .unwrap_or(std::time::UNIX_EPOCH);
            Some((modified, entry.path()))
        })
        .collect();
    if backups.len() <= keep {
        return;
    }
    backups.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in backups.into_iter().skip(keep) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn gateway_rejects_other_origins_and_embedded_credentials() {
        let sha = "a".repeat(64);
        assert!(gateway_url("https://icc-upload.xyls.us.kg", &sha, false).is_ok());
        for url in [
            "https://evil.example",
            "http://icc-upload.xyls.us.kg",
            "https://a@icc-upload.xyls.us.kg",
            "https://icc-upload.xyls.us.kg/path",
            "https://icc-upload.xyls.us.kg?token=bad",
        ] {
            assert!(gateway_url(url, &sha, false).is_err(), "{url}");
        }
    }

    #[test]
    fn local_changes_require_a_fresh_preview_before_writing() {
        assert!(ensure_local_version("new", "old")
            .unwrap_err()
            .starts_with("conflict:"));
        assert!(ensure_local_version("same", "same").is_ok());
    }

    #[test]
    fn manifest_fingerprint_distinguishes_automation_flag_and_content() {
        let manifest = SyncManifest {
            schema_version: 1,
            presets: vec![],
            icc_files: vec![],
            process_rules: vec![],
            shortcuts: vec![],
        };
        let fp_true = manifest_fingerprint(&manifest, true);
        let fp_false = manifest_fingerprint(&manifest, false);
        assert_ne!(fp_true, fp_false);
        assert_eq!(fp_true.len(), 64);
    }

    #[test]
    fn prune_restore_backups_keeps_only_newest_entries() {
        let dir = std::env::temp_dir().join(format!("filter-prune-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        for i in 0..7 {
            let p = dir.join(format!("before-cloud-restore-{i}.json"));
            std::fs::write(&p, b"{}").unwrap();
            std::thread::sleep(Duration::from_millis(15));
        }
        std::fs::write(dir.join("app.json"), b"{}").unwrap();
        prune_restore_backups(&dir, 5);
        let remaining: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(remaining.len(), 6); // 5 restore backups + app.json
        assert!(remaining.contains(&"app.json".to_string()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn classify_divergence_detects_new_device_remote_newer_and_local_changes() {
        let empty_cloud = SyncStatus {
            revision: 0,
            updated_at: None,
            preset_count: 0,
            icc_count: 0,
            shortcut_count: 0,
            process_rule_count: 0,
        };
        assert_eq!(
            classify_divergence(&empty_cloud, None, true, "core-local", "full-local", 8, 13),
            None
        );

        let cloud_v1 = SyncStatus {
            revision: 1,
            updated_at: Some("2026-12-02T15:28:39Z".into()),
            preset_count: 8,
            icc_count: 17,
            shortcut_count: 2,
            process_rule_count: 1,
        };
        let new_dev =
            classify_divergence(&cloud_v1, None, true, "core-13", "full-13", 0, 0).unwrap();
        assert_eq!(new_dev.reason, "unaligned_new_device");
        assert_eq!(new_dev.remote_icc_count, 17);

        let mut cursor_v1 = SyncCursor::default();
        cursor_v1.set_baseline(
            1,
            true,
            "core-17".into(),
            "full-17".into(),
            "2026-12-02T15:28:39Z".into(),
        );
        assert_eq!(
            classify_divergence(&cloud_v1, Some(&cursor_v1), true, "core-17", "full-17", 8, 17),
            None
        );
        // Toggling include_automation ON -> OFF must stay aligned via core_fp.
        assert_eq!(
            classify_divergence(
                &cloud_v1,
                Some(&cursor_v1),
                false,
                "core-17",
                "full-17",
                8,
                17
            ),
            None
        );

        let local_diff = classify_divergence(
            &cloud_v1,
            Some(&cursor_v1),
            true,
            "core-13",
            "full-13",
            8,
            13,
        )
        .unwrap();
        assert_eq!(local_diff.reason, "local_changed");
        assert_eq!(local_diff.local_icc_count, 13);
        assert_eq!(local_diff.remote_icc_count, 17);

        let cloud_v2 = SyncStatus {
            revision: 2,
            ..cloud_v1
        };
        let remote_diff = classify_divergence(
            &cloud_v2,
            Some(&cursor_v1),
            true,
            "core-17",
            "full-17",
            8,
            17,
        )
        .unwrap();
        assert_eq!(remote_diff.reason, "remote_newer");
        assert_eq!(remote_diff.remote_revision, 2);
    }

    #[test]
    fn per_account_auto_sync_prefs_isolate_new_accounts_and_preserve_legacy_baseline() {
        // Brand-new account with no cursor must NOT inherit legacy cloud_auto_sync=true.
        assert_eq!(resolve_prefs_from_cursor(None, true, false), (false, true));

        // Legacy account that already has a baseline inherits legacy flags until explicitly set.
        let legacy = SyncCursor {
            synced_revision: 3,
            synced_local_version: "legacy-fp".into(),
            synced_at: "2026-12-02T15:28:39Z".into(),
            ..Default::default()
        };
        assert_eq!(
            resolve_prefs_from_cursor(Some(&legacy), true, false),
            (true, false)
        );

        // Explicit per-account preferences override legacy settings.
        let explicit = SyncCursor {
            auto_sync_enabled: Some(false),
            include_automation: Some(true),
            ..legacy
        };
        assert_eq!(
            resolve_prefs_from_cursor(Some(&explicit), true, false),
            (false, true)
        );
    }

    #[test]
    fn validate_manifest_core_allows_restore_when_optional_automation_is_invalid() {
        let manifest = SyncManifest {
            schema_version: 1,
            presets: vec![],
            icc_files: vec![],
            process_rules: vec![config::ProcessRule {
                id: "r1".into(),
                process_name: "game.exe".into(),
                config_name: "missing-preset".into(),
                enabled: true,
                restore_on_exit: false,
            }],
            shortcuts: vec![],
        };
        assert!(cloud_sync_model::validate_manifest(&manifest).is_err());
        assert!(cloud_sync_model::validate_manifest_core(&manifest).is_ok());
    }
}
