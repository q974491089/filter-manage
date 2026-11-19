//! Explicit manual backup. Account tokens and ICC bytes never cross public IPC.
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{
    auth::SyncAuthorization,
    cloud_sync_files,
    cloud_sync_model::{self, LocalScan, SyncManifest, SyncSnapshot},
    config, icc,
};

static RUNNING: AtomicBool = AtomicBool::new(false);
static PREVIEW_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
struct Operation;
impl Operation {
    fn begin() -> Result<Self, String> {
        RUNNING
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| Self)
            .map_err(|_| "云备份操作正在进行，请等待完成".into())
    }
}
impl Drop for Operation {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::Release);
    }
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    revision: u64,
    updated_at: Option<String>,
    preset_count: usize,
    icc_count: usize,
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
struct Prepare {
    upload_id: String,
    gateway_url: String,
    actions: Vec<UploadAction>,
}
#[derive(Deserialize)]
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
struct DownloadToken {
    gateway_url: String,
    token: String,
}

fn network_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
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
    base.set_path(&format!(
        "/v1/sync/icc/{hash}{}",
        if prove { "/prove" } else { "" }
    ));
    Ok(base)
}

async fn response_bytes(
    mut response: reqwest::Response,
    maximum: usize,
) -> Result<Vec<u8>, String> {
    if !response.status().is_success() {
        return Err(format!(
            "ICC 传输失败（HTTP {}）",
            response.status().as_u16()
        ));
    }
    if response
        .content_length()
        .is_some_and(|n| n > maximum as u64)
    {
        return Err("ICC 响应超过大小限制".into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "ICC 传输中断")? {
        if bytes.len() + chunk.len() > maximum {
            return Err("ICC 响应超过大小限制".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn scan() -> Result<LocalScan, String> {
    let _guard = config::lock_store()?;
    let _files = icc::lock_icc_files()?;
    cloud_sync_model::scan_local(&config::read_store()?, &icc::color_dir())
}
async fn scan_async() -> Result<LocalScan, String> {
    tauri::async_runtime::spawn_blocking(scan)
        .await
        .map_err(|_| "读取本机备份失败".to_string())?
}

fn ensure_local_version(actual: &str, expected: &str) -> Result<(), String> {
    if actual != expected {
        Err("conflict:本机方案或 ICC 已变化，请刷新预览后重试".into())
    } else {
        Ok(())
    }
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
    let auth = SyncAuthorization::capture().await?;
    let snapshot: SyncSnapshot = auth
        .request_json(&app, Method::GET, "/api/market/sync", None)
        .await?;
    Ok(SyncStatus::from(&snapshot))
}

#[tauri::command]
pub async fn cloud_sync_upload(
    app: tauri::AppHandle,
    base_revision: u64,
    expected_local_version: String,
    include_automation: bool,
) -> Result<SyncUploadResult, String> {
    let _operation = Operation::begin()?;
    let auth = SyncAuthorization::capture().await?;
    let mut local = scan_async().await?;
    ensure_local_version(&local.local_version, &expected_local_version)?;
    if !local.can_upload {
        return Err("本机存在无法备份的方案或 ICC，请查看预览说明".into());
    }
    if !include_automation {
        local.manifest.process_rules.clear();
        local.manifest.shortcuts.clear();
    }
    cloud_sync_model::validate_manifest(&local.manifest)?;
    let prepared: Prepare = auth
        .request_json(
            &app,
            Method::POST,
            "/api/market/sync/prepare",
            Some(&json!({"baseRevision":base_revision,"manifest":local.manifest})),
        )
        .await?;
    if prepared.upload_id.is_empty() || prepared.actions.len() > local.bytes_by_sha.len() {
        return Err("云端上传计划无效".into());
    }
    let (receipts, uploaded_files) = execute_actions(&prepared, &local.bytes_by_sha, || {
        auth.with_current(|| Ok(()))
    })
    .await?;
    auth.with_current(|| Ok(()))?;
    ensure_local_version(&scan_async().await?.local_version, &expected_local_version)?;
    let snapshot: SyncSnapshot = auth
        .request_json(
            &app,
            Method::POST,
            "/api/market/sync/commit",
            Some(&json!({"uploadId":prepared.upload_id,"receipts":receipts})),
        )
        .await?;
    Ok(SyncUploadResult {
        status: SyncStatus::from(&snapshot),
        uploaded_files,
        reused_files: local.bytes_by_sha.len().saturating_sub(uploaded_files),
    })
}

async fn execute_actions(
    prepared: &Prepare,
    bytes: &HashMap<String, Vec<u8>>,
    authorize: impl Fn() -> Result<(), String>,
) -> Result<(Vec<String>, usize), String> {
    let client = network_client()?;
    let mut receipts = Vec::new();
    let mut handled = HashSet::new();
    let mut uploaded_files = 0;
    for action in &prepared.actions {
        authorize()?;
        let data = bytes
            .get(&action.sha256)
            .ok_or("云端上传计划引用未知 ICC")?;
        if action.size_bytes != data.len() || !handled.insert(&action.sha256) {
            return Err("云端上传计划大小或文件重复".into());
        }
        let prove = action.action == "prove";
        let url = gateway_url(&prepared.gateway_url, &action.sha256, prove)?;
        let request = client.post(url).bearer_auth(&action.token);
        let request = if prove {
            let nonce = action
                .nonce
                .as_deref()
                .filter(|n| !n.is_empty() && n.len() <= 256)
                .ok_or("ICC 持有证明缺少验证值")?;
            let mut proof = Sha256::new();
            proof.update(nonce.as_bytes());
            proof.update(data);
            request.json(&json!({"proof":format!("{:x}",proof.finalize())}))
        } else if action.action == "upload" {
            uploaded_files += 1;
            request
                .header("Content-Type", "application/vnd.iccprofile")
                .body(data.clone())
        } else {
            return Err("云端返回未知 ICC 操作".into());
        };
        let response = request.send().await.map_err(|_| "ICC 上传连接失败")?;
        let response: Receipt = serde_json::from_slice(&response_bytes(response, 8192).await?)
            .map_err(|_| "ICC 上传回执格式无效")?;
        if response.sha256 != action.sha256 || response.receipt.is_empty() {
            return Err("ICC 上传回执不匹配".into());
        }
        receipts.push(response.receipt);
    }
    authorize()?;
    Ok((receipts, uploaded_files))
}

#[tauri::command]
pub async fn cloud_sync_restore(
    app: tauri::AppHandle,
    revision: u64,
    expected_local_version: String,
    include_automation: bool,
) -> Result<SyncRestoreResult, String> {
    let _operation = Operation::begin()?;
    let auth = SyncAuthorization::capture().await?;
    let snapshot: SyncSnapshot = auth
        .request_json(&app, Method::GET, "/api/market/sync", None)
        .await?;
    if snapshot.revision != revision {
        return Err("conflict:云备份版本已变化，请刷新后重试".into());
    }
    let manifest = snapshot.manifest.ok_or("云端尚无备份")?;
    cloud_sync_model::validate_manifest(&manifest)?;
    let local = scan_async().await?;
    ensure_local_version(&local.local_version, &expected_local_version)?;
    let mut bytes = HashMap::new();
    let client = network_client()?;
    for file in &manifest.icc_files {
        if bytes.contains_key(&file.sha256) {
            continue;
        }
        auth.with_current(|| Ok(()))?;
        if let Some(existing) = local.bytes_by_sha.get(&file.sha256) {
            bytes.insert(file.sha256.clone(), existing.clone());
            continue;
        }
        let ticket: DownloadToken = auth
            .request_json(
                &app,
                Method::POST,
                "/api/market/sync/download-token",
                Some(&json!({"revision":revision,"sha256":file.sha256})),
            )
            .await?;
        let response = client
            .get(gateway_url(&ticket.gateway_url, &file.sha256, false)?)
            .bearer_auth(ticket.token)
            .send()
            .await
            .map_err(|_| "下载 ICC 失败")?;
        let data = response_bytes(response, 2 * 1024 * 1024).await?;
        if data.len() != file.size_bytes || format!("{:x}", Sha256::digest(&data)) != file.sha256 {
            return Err(format!("ICC 下载完整性校验失败：{}", file.name));
        }
        cloud_sync_model::validate_icc_bytes(&data)?;
        bytes.insert(file.sha256.clone(), data);
    }
    let latest: SyncSnapshot = auth
        .request_json(&app, Method::GET, "/api/market/sync", None)
        .await?;
    if latest.revision != revision {
        return Err("conflict:下载期间云备份已变化，请刷新后重试".into());
    }
    let commit_auth = auth.clone();
    let mut result = tauri::async_runtime::spawn_blocking(move || {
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
    auth.with_current(|| {
        if include_automation {
            result
                .warnings
                .push("恢复的进程规则和快捷键已保存，将在下次启动软件后生效".into());
        }
        if let Err(error) = crate::tray::refresh_tray_menu(app) {
            result
                .warnings
                .push(format!("方案已恢复，托盘菜单刷新失败：{error}"));
        }
        Ok(())
    })?;
    Ok(result)
}

fn commit_restore(
    manifest: &SyncManifest,
    bytes: HashMap<String, Vec<u8>>,
    expected: &str,
    automation: bool,
) -> Result<SyncRestoreResult, String> {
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
    let backup = config::get_config_dir()?.join(format!(
        "before-cloud-restore-{}.json",
        uuid::Uuid::new_v4()
    ));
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
    Ok(result)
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

    #[tokio::test]
    #[ignore = "requires the dedicated loopback Go/Worker interoperability fixtures"]
    async fn native_transport_uploads_proves_and_restores_with_real_local_services() {
        use cloud_sync_model::{IccFile, SyncManifest};
        let base = std::env::var("FILTER_SYNC_TEST_API").expect("test API URL");
        assert!(base.starts_with("http://127.0.0.1:"));
        let client = network_client().unwrap();
        let mut profile = vec![0u8; 132];
        profile[..4].copy_from_slice(&132u32.to_be_bytes());
        profile[36..40].copy_from_slice(b"acsp");
        profile[45..61].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
        let sha = format!("{:x}", Sha256::digest(&profile));
        let colors: config::ColorConfig = serde_json::from_value(json!({"name":"native interop","icon":null,"brightness":5,"contrast":0,"gamma":1.1,"digital_vibrance":50,"rgb_r":0,"rgb_g":0,"rgb_b":0,"icc_profile":"native.icc","resolution":null})).unwrap();
        let manifest = SyncManifest {
            schema_version: 1,
            presets: vec![colors],
            icc_files: vec![IccFile {
                name: "native.icc".into(),
                sha256: sha.clone(),
                size_bytes: profile.len(),
            }],
            process_rules: vec![],
            shortcuts: vec![],
        };
        let mut snapshots = Vec::new();
        for index in 1..=2 {
            let session: serde_json::Value = client.post(format!("{base}/api/market/auth/email/login"))
                .json(&json!({"email":format!("cloud{index}@example.com"),"password":"synthetic-cloud-password"})).send().await.unwrap().json().await.unwrap();
            let token = session["token"].as_str().unwrap();
            let snapshot: SyncSnapshot = client
                .get(format!("{base}/api/market/sync"))
                .bearer_auth(token)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let plan: Prepare = client
                .post(format!("{base}/api/market/sync/prepare"))
                .bearer_auth(token)
                .json(&json!({"baseRevision":snapshot.revision,"manifest":manifest}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            assert_eq!(
                plan.actions[0].action,
                if index == 1 { "upload" } else { "prove" }
            );
            let bytes = HashMap::from([(sha.clone(), profile.clone())]);
            let (receipts, uploaded) = execute_actions(&plan, &bytes, || Ok(())).await.unwrap();
            assert_eq!(uploaded, if index == 1 { 1 } else { 0 });
            let response = client
                .post(format!("{base}/api/market/sync/commit"))
                .bearer_auth(token)
                .json(&json!({"uploadId":plan.upload_id,"receipts":receipts}))
                .send()
                .await
                .unwrap();
            assert!(response.status().is_success());
            let committed: SyncSnapshot = response.json().await.unwrap();
            let download: DownloadToken = client
                .post(format!("{base}/api/market/sync/download-token"))
                .bearer_auth(token)
                .json(&json!({"revision":committed.revision,"sha256":sha}))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let response = client
                .get(gateway_url(&download.gateway_url, &sha, false).unwrap())
                .bearer_auth(download.token)
                .send()
                .await
                .unwrap();
            let downloaded = response_bytes(response, 2 * 1024 * 1024).await.unwrap();
            assert_eq!(downloaded, profile);
            snapshots.push(committed);
        }
        let dir =
            std::env::temp_dir().join(format!("filter-native-interop-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let restored_manifest = snapshots[0].manifest.as_ref().unwrap();
        let installed = cloud_sync_files::install_files(
            &dir,
            &[("native.icc".into(), sha.clone())],
            &HashMap::from([(sha, profile)]),
        )
        .unwrap();
        let (store, summary) = cloud_sync_model::merge_manifest(
            &config::AppStore::default(),
            restored_manifest,
            &installed.names,
            false,
        )
        .unwrap();
        assert_eq!(summary.restored_presets, 1);
        assert_eq!(store.presets[0].icc_profile.as_deref(), Some("native.icc"));
        drop(installed);
        std::fs::remove_dir(dir).unwrap();
    }
}
