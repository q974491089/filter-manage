use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use futures_util::StreamExt;
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

const PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IENEMUQ0NDVBMTMwMDhFQ0EKUldUS2pnQVRXa1Fkeld0YVdwb1N0clJybkp0OFR2cDhUdUhUSXNvZUZjOEpTdzBrSDFYQXBLcjYK";

// ─── 数据结构 ────────────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Mirror {
    pub name: String,
    pub url: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub has_update: bool,
    pub version: String,
    pub notes: String,
    pub signature: String,
    pub mirrors: Vec<Mirror>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct ProgressPayload {
    downloaded: u64,
    total: u64,
}

#[derive(Serialize, Clone)]
struct ErrPayload {
    message: String,
}

// ─── 共享状态 ────────────────────────────────────────────────────────────────

pub struct UpdaterState {
    pub pending: Mutex<Option<UpdateInfo>>,
    pub staged_path: Mutex<Option<PathBuf>>,
    pub cancel: Arc<AtomicBool>,
    pub downloading: Arc<AtomicBool>,
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self {
            pending: Mutex::new(None),
            staged_path: Mutex::new(None),
            cancel: Arc::new(AtomicBool::new(false)),
            downloading: Arc::new(AtomicBool::new(false)),
        }
    }
}

// ─── 命令 ────────────────────────────────────────────────────────────────────

#[tauri::command]
pub async fn check_update(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdateInfo, String> {
    let current = app.package_info().version.to_string();
    let hosts = crate::server_env::update_api_hosts();

    let client = crate::server_env::http_client_builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;

    let fetch = |host: &str| {
        let client = client.clone();
        let url = format!("{host}/api/check-update?current={current}");
        async move {
            let resp = client.get(&url).send().await?;
            if !resp.status().is_success() {
                return Ok(None);
            }
            resp.json::<UpdateInfo>().await.map(Some)
        }
    };

    // 单域名（预发）直接请求；双域名竞速取「先成功者」而非「先完成者」：
    // DNS/连接失败往往几毫秒就返回，若让它抢先并 abort 掉健康的一方，
    // 就白白降级到 GitHub。先完成的一方失败时，改等另一方。
    let info: Option<UpdateInfo> = if hosts.len() < 2 {
        match hosts.first() {
            Some(host) => fetch(host).await.ok().flatten(),
            None => None,
        }
    } else {
        let mut fut_a = tokio::spawn(fetch(hosts[0]));
        let mut fut_b = tokio::spawn(fetch(hosts[1]));
        tokio::select! {
            a = &mut fut_a => match a.ok().and_then(|r| r.ok()).flatten() {
                Some(i) => { fut_b.abort(); Some(i) }
                None => fut_b.await.ok().and_then(|r| r.ok()).flatten(),
            },
            b = &mut fut_b => match b.ok().and_then(|r| r.ok()).flatten() {
                Some(i) => { fut_a.abort(); Some(i) }
                None => fut_a.await.ok().and_then(|r| r.ok()).flatten(),
            },
        }
    };

    let info = match info {
        Some(i) => i,
        None => return fallback_check(&app, &state).await,
    };

    *state.pending.lock().unwrap() = Some(info.clone());
    Ok(info)
}

#[tauri::command]
pub async fn download_update(
    app: AppHandle,
    state: State<'_, UpdaterState>,
    url: String,
) -> Result<(), String> {
    if state.downloading.swap(true, Ordering::SeqCst) {
        return Err("download already in progress".into());
    }

    state.cancel.store(false, Ordering::SeqCst);

    let sig = match state.pending.lock().unwrap().as_ref() {
        Some(u) => u.signature.clone(),
        None => {
            state.downloading.store(false, Ordering::SeqCst);
            return Err("no pending update; call check_update first".into());
        }
    };

    let version = state
        .pending
        .lock()
        .unwrap()
        .as_ref()
        .map(|u| u.version.clone())
        .unwrap_or_default();

    let client = match crate::server_env::http_client_builder()
        .connect_timeout(Duration::from_secs(10))
        // 用「空闲读取超时」而不是 `timeout()` 的整请求超时：后者从连接开始计时到
        // body 读完为止，安装包大 + 网速慢时会在固定秒数被整段掐断，明明还在正常下载。
        // read_timeout 只在「迟迟收不到下一个数据块」时才中断，慢速连接不会误杀。
        .read_timeout(Duration::from_secs(30))
        .build()
    {
        Ok(c) => c,
        Err(e) => {
            state.downloading.store(false, Ordering::SeqCst);
            return Err(e.to_string());
        }
    };

    let resp = match client.get(&url).send().await {
        Ok(r) if r.status().is_success() => r,
        Ok(r) => {
            state.downloading.store(false, Ordering::SeqCst);
            let msg = format!("download failed: HTTP {}", r.status());
            let _ = app.emit("update://error", ErrPayload { message: msg.clone() });
            return Err(msg);
        }
        Err(e) => {
            state.downloading.store(false, Ordering::SeqCst);
            let msg = format!("download failed: {e}");
            let _ = app.emit("update://error", ErrPayload { message: msg.clone() });
            return Err(msg);
        }
    };

    let total = resp.content_length().unwrap_or(0);
    let tmp = std::env::temp_dir().join(format!("filter-manage-update-{version}.exe"));

    let mut file = match tokio::fs::File::create(&tmp).await {
        Ok(f) => f,
        Err(e) => {
            state.downloading.store(false, Ordering::SeqCst);
            return Err(e.to_string());
        }
    };

    let mut downloaded: u64 = 0;
    let mut stream = resp.bytes_stream();

    while let Some(chunk) = stream.next().await {
        if state.cancel.load(Ordering::SeqCst) {
            drop(file);
            let _ = tokio::fs::remove_file(&tmp).await;
            state.downloading.store(false, Ordering::SeqCst);
            let _ = app.emit("update://cancelled", ());
            return Ok(());
        }

        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => {
                drop(file);
                let _ = tokio::fs::remove_file(&tmp).await;
                state.downloading.store(false, Ordering::SeqCst);
                let msg = format!("download stream error: {e}");
                let _ = app.emit("update://error", ErrPayload { message: msg.clone() });
                return Err(msg);
            }
        };

        if let Err(e) = tokio::io::AsyncWriteExt::write_all(&mut file, &chunk).await {
            drop(file);
            let _ = tokio::fs::remove_file(&tmp).await;
            state.downloading.store(false, Ordering::SeqCst);
            let msg = format!("write error: {e}");
            let _ = app.emit("update://error", ErrPayload { message: msg.clone() });
            return Err(msg);
        }

        downloaded += chunk.len() as u64;
        let _ = app.emit("update://progress", ProgressPayload { downloaded, total });
    }

    drop(file);
    state.downloading.store(false, Ordering::SeqCst);

    match verify_minisign(&tmp, &sig) {
        Ok(()) => {
            *state.staged_path.lock().unwrap() = Some(tmp);
            let _ = app.emit("update://verified", ());
            Ok(())
        }
        Err(e) => {
            let _ = tokio::fs::remove_file(&tmp).await;
            let msg = format!("签名校验失败: {e}");
            let _ = app.emit("update://error", ErrPayload { message: msg.clone() });
            Err(msg)
        }
    }
}

#[tauri::command]
pub fn cancel_update_download(state: State<'_, UpdaterState>) -> Result<(), String> {
    state.cancel.store(true, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub fn install_update(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<(), String> {
    let path = state
        .staged_path
        .lock()
        .unwrap()
        .take()
        .ok_or("no staged update; download and verify first")?;

    if !path.exists() {
        return Err("staged update file missing".into());
    }

    std::process::Command::new(&path)
        .args(["/P", "/R", "/UPDATE"])
        .spawn()
        .map_err(|e| format!("failed to launch installer: {e}"))?;

    // 直接 exit 会跳过 RunEvent::Exit 的清理：托盘图标残留、AMD 状态不还原，
    // 残留的窗口/图标句柄还可能让安装器覆盖文件失败
    crate::shutdown_runtime(&app);
    std::process::exit(0);
}

// ─── 内部函数 ────────────────────────────────────────────────────────────────

async fn fallback_check(
    app: &AppHandle,
    state: &State<'_, UpdaterState>,
) -> Result<UpdateInfo, String> {
    use tauri_plugin_updater::UpdaterExt;

    let updater = app.updater().map_err(|e| e.to_string())?;
    match updater.check().await {
        Ok(Some(update)) => {
            let info = UpdateInfo {
                has_update: true,
                version: update.version.clone(),
                notes: update.body.clone().unwrap_or_default(),
                signature: update.signature.clone(),
                mirrors: vec![Mirror {
                    name: "GitHub 直连".into(),
                    url: update.download_url.to_string(),
                }],
            };
            *state.pending.lock().unwrap() = Some(info.clone());
            Ok(info)
        }
        Ok(None) => Ok(UpdateInfo {
            has_update: false,
            version: String::new(),
            notes: String::new(),
            signature: String::new(),
            mirrors: vec![],
        }),
        Err(e) => Err(format!("check_update failed: {e}")),
    }
}

/// 规范化服务端下发的 signature，得到 minisign 明文。
///
/// 兼容：
/// - 正确格式：与 GitHub `latest.json` 一致，单层 base64(minisign 文本)
/// - 历史错误：CI 把 `.sig` 再 `@base64` 一次，且 shell 捕获了 jq 的引号 / 尾部 `\r`
/// - 明文 minisign（以 `untrusted comment:` 开头）
fn normalize_signature_text(signature_b64: &str) -> Result<String, String> {
    let s = signature_b64
        .trim()
        .trim_matches(|c| c == '"' || c == '\'')
        .trim();

    if s.starts_with("untrusted comment:") {
        return Ok(s.to_string());
    }

    let decode_utf8 = |input: &str| -> Result<String, String> {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(input.trim())
            .map_err(|e| format!("signature base64 decode: {e}"))?;
        let text = std::str::from_utf8(&bytes)
            .map_err(|e| format!("signature utf-8: {e}"))?
            .trim()
            .trim_matches(|c| c == '"' || c == '\'')
            .trim()
            .to_string();
        Ok(text)
    };

    let once = decode_utf8(s)?;
    if once.starts_with("untrusted comment:") {
        return Ok(once);
    }

    // 二次编码的历史脏数据：再解一层
    let twice = decode_utf8(&once)?;
    if twice.starts_with("untrusted comment:") {
        return Ok(twice);
    }

    Err("signature is not a valid minisign payload after decode".into())
}

fn verify_minisign(file_path: &Path, signature_b64: &str) -> Result<(), String> {
    let data = std::fs::read(file_path).map_err(|e| e.to_string())?;

    let pubkey_bytes = base64::engine::general_purpose::STANDARD
        .decode(PUBKEY)
        .map_err(|e| e.to_string())?;
    let pubkey_text =
        std::str::from_utf8(&pubkey_bytes).map_err(|e| e.to_string())?;
    let public_key =
        PublicKey::decode(pubkey_text).map_err(|e| e.to_string())?;

    let sig_text = normalize_signature_text(signature_b64)?;
    let signature =
        Signature::decode(&sig_text).map_err(|e| e.to_string())?;

    public_key
        .verify(&data, &signature, true)
        .map_err(|e| e.to_string())?;

    Ok(())
}
