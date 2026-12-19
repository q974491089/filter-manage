// Client account credentials remain in Windows Credential Manager. Public IPC
// snapshots and events never contain the bearer token. Each request captures its
// environment before any await, and account mutations run under one async lock.

use crate::{config::get_config_dir, server_env};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tauri::Emitter;
use time::{format_description::well_known::Rfc3339, OffsetDateTime};

#[path = "account.rs"]
pub(crate) mod account;

const KEYRING_SERVICE: &str = "filter-manage";
const LEGACY_CACHE: &str = "auth-session.json";
const LISTEN_TIMEOUT: Duration = Duration::from_secs(300);
static AUTH_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static OAUTH: Mutex<Option<Arc<OAuthAttempt>>> = Mutex::new(None);
static LEGACY_CLEANED: AtomicBool = AtomicBool::new(false);
struct AuthIntent {
    generation: u64,
    operation_id: Option<String>,
    account_generation: u64,
    account_operation_id: Option<String>,
    cancelled_account_operations: std::collections::VecDeque<String>,
}
static INTENT: Mutex<AuthIntent> = Mutex::new(AuthIntent {
    generation: 0,
    operation_id: None,
    account_generation: 0,
    account_operation_id: None,
    cancelled_account_operations: std::collections::VecDeque::new(),
});

fn begin_intent(operation_id: String) -> Result<u64, String> {
    let mut intent = INTENT.lock().map_err(|_| "登录状态锁不可用".to_string())?;
    intent.generation = intent.generation.wrapping_add(1);
    intent.operation_id = Some(operation_id);
    intent.account_operation_id = None;
    let gen = intent.generation;
    drop(intent);
    crate::cloud_sync::cancel_auto_sync();
    Ok(gen)
}
fn intent_generation() -> Result<u64, String> {
    INTENT
        .lock()
        .map(|i| i.generation)
        .map_err(|_| "登录状态锁不可用".into())
}
fn with_current_intent<T>(
    scope: &Scope,
    generation: u64,
    f: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let intent = INTENT.lock().map_err(|_| "登录状态锁不可用".to_string())?;
    if intent.generation != generation || Scope::current().env != scope.env {
        return Err("cancelled:登录请求已取消或接口环境已切换".into());
    }
    f()
}
#[tauri::command]
pub async fn auth_cancel_email(operation_id: String) -> Result<(), String> {
    let mut intent = INTENT.lock().map_err(|_| "登录状态锁不可用".to_string())?;
    if intent.operation_id.as_deref() == Some(&operation_id) {
        intent.generation = intent.generation.wrapping_add(1);
        intent.operation_id = None;
    }
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub id: String,
    pub display_name: String,
    #[serde(default)]
    pub email: String,
    pub status: String,
    pub created_at: String,
    pub updated_at: String,
}

// Deliberately not Serialize/Debug: this is the private server wire response.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Session {
    token: String,
    expires_at: String,
    account: Account,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSession {
    pub api_env: String,
    pub expires_at: String,
    pub account: Account,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSession {
    api_env: String,
    token: String,
    expires_at: String,
    account: Account,
    contributor_id: String,
    contributor_bound: bool,
}

impl StoredSession {
    fn public(&self) -> PublicSession {
        PublicSession {
            api_env: self.api_env.clone(),
            expires_at: self.expires_at.clone(),
            account: self.account.clone(),
        }
    }
    fn usable(&self) -> bool {
        self.account.status == "ACTIVE"
            && valid_token(&self.token)
            && OffsetDateTime::parse(&self.expires_at, &Rfc3339)
                .map(|expires| expires > OffsetDateTime::now_utc())
                .unwrap_or(false)
            && uuid::Uuid::parse_str(&self.contributor_id).is_ok()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthProvider {
    pub id: String,
    #[serde(default)]
    pub start_url: String,
}
#[derive(Deserialize)]
struct ProviderPayload {
    providers: Vec<AuthProvider>,
}

#[derive(Clone, PartialEq, Eq)]
struct Scope {
    env: String,
    base: String,
    backup_bases: Vec<String>,
    service: String,
}
impl Scope {
    fn current() -> Self {
        let ordered = server_env::ordered_market_api_hosts();
        let primary = server_env::market_api_base();
        let env = if primary == server_env::STAGING_API {
            "staging"
        } else {
            "production"
        };
        let mut iter = ordered.into_iter().map(str::to_string);
        let base = iter.next().unwrap_or_else(|| primary.to_string());
        let backup_bases = iter.collect();
        Self {
            env: env.into(),
            base,
            backup_bases,
            service: KEYRING_SERVICE.into(),
        }
    }
    fn candidate_bases(&self) -> Vec<&str> {
        let mut out = Vec::with_capacity(1 + self.backup_bases.len());
        out.push(self.base.as_str());
        for backup in &self.backup_bases {
            if !backup.is_empty() && !out.iter().any(|existing| *existing == backup.as_str()) {
                out.push(backup.as_str());
            }
        }
        out
    }
    /// OAuth 浏览器跳转与 link/start 固定走主域名，确保服务端按 Host 拼出的 redirect_uri
    /// 与第三方 OAuth App 注册的回调地址一致；测试桩等非线上域名则保持原 base。
    fn oauth_start_base(&self) -> &str {
        if self.env == server_env::ENV_PRODUCTION
            && server_env::PROD_MARKET_HOSTS
                .iter()
                .any(|host| *host == self.base.as_str())
        {
            server_env::PROD_MARKET_API
        } else {
            &self.base
        }
    }
    fn auth_url_on(base: &str, route: &str) -> String {
        format!("{base}/api/market/auth/{route}")
    }
    fn oauth_start_url(&self, route: &str) -> String {
        Self::auth_url_on(self.oauth_start_base(), route)
    }
    fn entry(&self) -> Result<keyring::Entry, String> {
        keyring::Entry::new(&self.service, &format!("auth_session:{}", self.env))
            .map_err(|_| "Windows 凭据管理器不可用，请检查当前用户登录状态".into())
    }
    fn saved_login_entry(&self) -> Result<keyring::Entry, String> {
        keyring::Entry::new(&self.service, &format!("saved_login:{}", self.env))
            .map_err(|_| "Windows 凭据管理器不可用，请检查当前用户登录状态".into())
    }
}

// Deliberately not Debug: stays strictly in Rust + Windows Credential Manager and is never uploaded or returned to JS.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SavedLoginRecord {
    api_env: String,
    email: String,
    password: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SavedLoginInfo {
    pub api_env: String,
    pub email: String,
    pub has_password: bool,
}

fn load_saved_login(scope: &Scope) -> Result<Option<SavedLoginRecord>, String> {
    let bytes = match scope.saved_login_entry()?.get_secret() {
        Ok(bytes) => bytes,
        Err(keyring::Error::NoEntry) => return Ok(None),
        Err(_) => return Err("读取已保存的本机登录信息失败，请检查 Windows 凭据管理器".into()),
    };
    let record: SavedLoginRecord = match serde_json::from_slice(&bytes) {
        Ok(record) => record,
        Err(_) => {
            let _ = clear_saved_login(scope);
            return Ok(None);
        }
    };
    if record.api_env != scope.env || record.email.trim().is_empty() || record.password.is_empty() {
        let _ = clear_saved_login(scope);
        return Ok(None);
    }
    Ok(Some(record))
}

fn save_saved_login(scope: &Scope, email: &str, password: &str) -> Result<(), String> {
    let email = email.trim();
    if email.is_empty() || email.len() > 254 || password.is_empty() || password.len() > 256 {
        return Err("无法保存无效的本机登录凭据".into());
    }
    let record = SavedLoginRecord {
        api_env: scope.env.clone(),
        email: email.to_string(),
        password: password.to_string(),
    };
    let bytes = serde_json::to_vec(&record).map_err(|_| "无法序列化本机登录凭据".to_string())?;
    scope
        .saved_login_entry()?
        .set_secret(&bytes)
        .map_err(|_| "保存本机登录凭据失败，请检查 Windows 凭据管理器；未写入明文缓存".into())
}

fn clear_saved_login(scope: &Scope) -> Result<(), String> {
    match scope.saved_login_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("清除本机登录凭据失败，请检查 Windows 凭据管理器".into()),
    }
}

fn resolve_login_password(
    scope: &Scope,
    email: &str,
    password: Option<String>,
    use_saved_password: Option<bool>,
) -> Result<String, String> {
    if use_saved_password == Some(true) {
        let saved = load_saved_login(scope)?
            .filter(|record| record.email.trim().eq_ignore_ascii_case(email.trim()))
            .ok_or_else(|| "本机未找到该账号的已保存密码，请重新输入密码".to_string())?;
        return Ok(saved.password);
    }
    let provided = password.unwrap_or_default();
    if provided.is_empty() {
        return Err("请输入密码".into());
    }
    Ok(provided)
}

fn sync_saved_login_after_password_change(
    scope: &Scope,
    account_email: &str,
    new_password: &str,
) {
    if account_email.trim().is_empty() || new_password.is_empty() {
        return;
    }
    if let Ok(Some(saved)) = load_saved_login(scope) {
        if saved.email.trim().eq_ignore_ascii_case(account_email.trim()) {
            let _ = save_saved_login(scope, account_email.trim(), new_password);
        }
    }
}

fn sync_saved_login_after_email_change(scope: &Scope, old_email: &str, new_email: &str) {
    if old_email.trim().is_empty() || new_email.trim().is_empty() {
        return;
    }
    if let Ok(Some(saved)) = load_saved_login(scope) {
        if saved.email.trim().eq_ignore_ascii_case(old_email.trim()) {
            let _ = save_saved_login(scope, new_email.trim(), &saved.password);
        }
    }
}

fn cleanup_legacy() -> Result<(), String> {
    if LEGACY_CLEANED.load(Ordering::Acquire) {
        return Ok(());
    }
    remove_legacy_cache(&get_config_dir()?.join(LEGACY_CACHE))?;
    // The old entry has no reliable environment label, so never migrate it.
    let legacy = keyring::Entry::new(KEYRING_SERVICE, "auth_token")
        .map_err(|_| "Windows 凭据管理器不可用".to_string())?;
    match legacy.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => (),
        Err(_) => return Err("清理旧登录凭据失败，请检查 Windows 凭据管理器".into()),
    }
    LEGACY_CLEANED.store(true, Ordering::Release);
    Ok(())
}
fn remove_legacy_cache(path: &std::path::Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Ok(()) => (),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
        Err(_) => return Err("清理旧登录缓存失败，请检查应用配置目录权限".into()),
    }
    Ok(())
}

fn load_stored_strict(scope: &Scope) -> Result<Option<StoredSession>, String> {
    let bytes = match scope.entry()?.get_secret() {
        Ok(bytes) => bytes,
        Err(keyring::Error::NoEntry) => return Ok(None),
        Err(_) => return Err("读取登录凭据失败，请检查 Windows 凭据管理器".into()),
    };
    let stored: StoredSession = match serde_json::from_slice(&bytes) {
        Ok(stored) => stored,
        Err(_) => {
            clear_stored(scope)?;
            eprintln!("[auth] discarded malformed credential record");
            return Err("unauthorized:登录凭据已损坏，请重新登录".into());
        }
    };
    if stored.api_env != scope.env {
        clear_stored(scope)?;
        eprintln!("[auth] discarded mismatched credential record");
        return Err("unauthorized:登录凭据环境不匹配，请重新登录".into());
    }
    Ok(Some(stored))
}
// A successful sign-in may replace a malformed record after it was cleared;
// native credential I/O failures still propagate and never become plaintext.
fn load_stored(scope: &Scope) -> Result<Option<StoredSession>, String> {
    match load_stored_strict(scope) {
        Err(err) if err.starts_with("unauthorized:") => Ok(None),
        result => result,
    }
}
fn save_stored(scope: &Scope, stored: &StoredSession) -> Result<(), String> {
    if stored.api_env != scope.env || !stored.usable() {
        return Err("登录响应无效，请重新登录".into());
    }
    let bytes = serde_json::to_vec(stored).map_err(|_| "无法保存登录信息".to_string())?;
    scope
        .entry()?
        .set_secret(&bytes)
        .map_err(|_| "保存登录凭据失败，请检查 Windows 凭据管理器；未写入明文缓存".into())
}
fn clear_stored(scope: &Scope) -> Result<(), String> {
    match scope.entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(_) => Err("清除登录凭据失败，请检查 Windows 凭据管理器".into()),
    }
}
fn invalidate(scope: &Scope, message: &str) -> String {
    match clear_stored(scope) {
        Ok(()) => format!("unauthorized:{message}"),
        Err(err) => format!("unauthorized:{message}；{err}"),
    }
}
fn usable_stored(scope: &Scope) -> Result<Option<StoredSession>, String> {
    match load_stored(scope)? {
        Some(stored) if stored.usable() => Ok(Some(stored)),
        Some(_) => {
            clear_stored(scope)?;
            Ok(None)
        }
        None => Ok(None),
    }
}
fn store_wire(scope: &Scope, wire: Session) -> Result<PublicSession, String> {
    let previous = load_stored(scope)?;
    let same_account = previous
        .as_ref()
        .filter(|s| s.account.id == wire.account.id);
    let stored = StoredSession {
        api_env: scope.env.clone(),
        token: wire.token,
        expires_at: wire.expires_at,
        account: wire.account,
        contributor_id: same_account
            .map(|s| s.contributor_id.clone())
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string()),
        contributor_bound: same_account.map(|s| s.contributor_bound).unwrap_or(false),
    };
    save_stored(scope, &stored)?;
    Ok(stored.public())
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionEvent {
    api_env: String,
    session: Option<PublicSession>,
}
fn emit_session(app: &tauri::AppHandle, scope: &Scope, session: Option<PublicSession>) {
    let has_session = session.is_some();
    if app
        .emit(
            "auth://session",
            SessionEvent {
                api_env: scope.env.clone(),
                session,
            },
        )
        .is_err()
    {
        eprintln!("[auth] failed to emit session state");
    }
    if has_session {
        crate::cloud_sync::notify_session_ready();
    } else {
        crate::cloud_sync::cancel_auto_sync();
    }
}
fn emit_invalidation(app: &tauri::AppHandle, scope: &Scope, err: &str) {
    if err.starts_with("unauthorized:") {
        emit_session(app, scope, None);
    }
}

fn client() -> Result<reqwest::Client, String> {
    server_env::http_client_builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法创建登录网络连接".into())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FailoverPolicy {
    /// 幂等 GET：任何网络传输错误或 Cloudflare 边缘不可达状态码均可切换备用域名。
    Idempotent,
    /// 非幂等写请求（send-code / register / login / refresh 等）：
    /// 仅在尚未送达源站的连接/DNS/TLS 失败（`err.is_connect()`）或 CF 源站连接错误
    /// （522/523/525/526/530）时切备，绝不在读超时、524、500/502/503 或 4xx 时重试。
    ConnectOnly,
}

fn should_failover_error(policy: FailoverPolicy, err: &reqwest::Error) -> bool {
    match policy {
        FailoverPolicy::Idempotent => true,
        FailoverPolicy::ConnectOnly => err.is_connect(),
    }
}

fn should_failover_status(policy: FailoverPolicy, status: reqwest::StatusCode) -> bool {
    match policy {
        FailoverPolicy::Idempotent => {
            matches!(status.as_u16(), 520 | 521 | 522 | 523 | 524 | 525 | 526 | 530)
        }
        FailoverPolicy::ConnectOnly => {
            matches!(status.as_u16(), 522 | 523 | 525 | 526 | 530)
        }
    }
}

async fn send_with_failover<F>(
    scope: &Scope,
    policy: FailoverPolicy,
    mut build: F,
) -> Result<reqwest::Response, reqwest::Error>
where
    F: FnMut(&str) -> reqwest::RequestBuilder,
{
    let bases = scope.candidate_bases();
    let total = bases.len();
    let mut last_err: Option<reqwest::Error> = None;
    for (idx, base) in bases.into_iter().enumerate() {
        let has_next = idx + 1 < total;
        match build(base).send().await {
            Ok(response) => {
                if has_next && should_failover_status(policy, response.status()) {
                    eprintln!(
                        "[auth] market host {base} returned HTTP {}, trying backup",
                        response.status().as_u16()
                    );
                    continue;
                }
                server_env::remember_preferred_market_host(base);
                return Ok(response);
            }
            Err(err) => {
                if has_next && should_failover_error(policy, &err) {
                    eprintln!(
                        "[auth] market host {base} failed (connect={} timeout={}), trying backup",
                        err.is_connect(),
                        err.is_timeout()
                    );
                    last_err = Some(err);
                    continue;
                }
                return Err(err);
            }
        }
    }
    Err(last_err.expect("Scope::candidate_bases is always non-empty"))
}

fn valid_token(value: &str) -> bool {
    value.len() == 43
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}
async fn api_error(resp: reqwest::Response) -> String {
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    let default = if status == 401 {
        "登录已失效，请重新登录"
    } else {
        "请求失败，请稍后再试"
    };
    let message = body
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or(default);
    match status {
        401 => format!("unauthorized:{message}"),
        403 if body.get("error").and_then(Value::as_str) == Some("reauthentication_required") => {
            format!("reauthentication_required:{message}")
        }
        409 => format!("conflict:{message}"),
        _ => message.into(),
    }
}
async fn post_json(scope: &Scope, route: &str, body: &Value) -> Result<reqwest::Response, String> {
    let http = client()?;
    send_with_failover(scope, FailoverPolicy::ConnectOnly, |base| {
        http.post(Scope::auth_url_on(base, route)).json(body)
    })
    .await
    .map_err(|_| "网络请求失败，请检查网络后重试".into())
}
async fn authenticated_response(
    scope: &Scope,
    response: reqwest::Response,
) -> Result<reqwest::Response, String> {
    if response.status().is_success() {
        return Ok(response);
    }
    let err = api_error(response).await;
    if err.starts_with("unauthorized:") {
        return Err(invalidate(scope, err.trim_start_matches("unauthorized:")));
    }
    Err(err)
}
async fn providers(scope: &Scope) -> Result<Vec<AuthProvider>, String> {
    let http = client()?;
    let response = send_with_failover(scope, FailoverPolicy::Idempotent, |base| {
        http.get(Scope::auth_url_on(base, "providers"))
    })
    .await
    .map_err(|_| "网络请求失败，请检查网络后重试".to_string())?;
    if !response.status().is_success() {
        return Err(api_error(response).await);
    }
    response
        .json::<ProviderPayload>()
        .await
        .map(|p| p.providers)
        .map_err(|_| "无法解析登录方式".into())
}

#[tauri::command]
pub async fn auth_get_providers() -> Result<Vec<AuthProvider>, String> {
    providers(&Scope::current()).await
}
async fn ensure_client_login_enabled() -> Result<(), String> {
    if crate::features::client_login_enabled() {
        return Ok(());
    }
    if crate::features::client_login_gate_pending() {
        let _ = crate::features::fetch_feature_flags().await;
        if crate::features::client_login_enabled() {
            return Ok(());
        }
    }
    Err("登录功能暂未开放，请稍后再试".into())
}

pub(crate) fn current_owner_key() -> Option<String> {
    let scope = Scope::current();
    let session = load_stored(&scope)
        .ok()
        .flatten()
        .filter(StoredSession::usable)?;
    Some(format!("{}:{}", scope.env, session.account.id))
}

#[tauri::command]
pub async fn auth_send_email_code(email: String) -> Result<Value, String> {
    ensure_client_login_enabled().await?;
    let scope = Scope::current();
    let response = post_json(&scope, "email/send-code", &json!({"email":email})).await?;
    if !response.status().is_success() {
        return Err(api_error(response).await);
    }
    response
        .json()
        .await
        .map_err(|_| "无法解析验证码发送结果".into())
}

#[tauri::command]
pub async fn auth_send_password_reset_code(email: String) -> Result<Value, String> {
    ensure_client_login_enabled().await?;
    let scope = Scope::current();
    let response = post_json(&scope, "email/reset/send-code", &json!({"email":email})).await?;
    if !response.status().is_success() {
        return Err(api_error(response).await);
    }
    response
        .json()
        .await
        .map_err(|_| "无法解析验证码发送结果".into())
}
async fn email_auth(
    app: &tauri::AppHandle,
    scope: &Scope,
    route: &str,
    body: Value,
    generation: u64,
) -> Result<PublicSession, String> {
    let response = post_json(scope, route, &body).await?;
    if !response.status().is_success() {
        return Err(api_error(response).await);
    }
    let wire = response
        .json::<Session>()
        .await
        .map_err(|_| "无法解析登录结果".to_string())?;
    let stale_token = wire.token.clone();
    let result = with_current_intent(scope, generation, || {
        let public = store_wire(scope, wire)?;
        emit_session(app, scope, Some(public.clone()));
        Ok(public)
    });
    if result.is_err() {
        revoke_unstored_session(scope.clone(), stale_token);
    }
    result
}
fn revoke_unstored_session(scope: Scope, token: String) {
    tauri::async_runtime::spawn(async move {
        if let Ok(http) = client() {
            match send_with_failover(&scope, FailoverPolicy::ConnectOnly, |base| {
                http.post(Scope::auth_url_on(base, "logout"))
                    .bearer_auth(&token)
            })
            .await
            {
                Ok(response)
                    if response.status().is_success()
                        || response.status() == reqwest::StatusCode::UNAUTHORIZED =>
                {
                    ()
                }
                _ => eprintln!("[auth] unused-session revocation unavailable"),
            }
        }
    });
}
#[tauri::command]
pub async fn auth_get_saved_login() -> Result<Option<SavedLoginInfo>, String> {
    let scope = Scope::current();
    Ok(load_saved_login(&scope)?.map(|record| SavedLoginInfo {
        api_env: record.api_env,
        email: record.email,
        has_password: !record.password.is_empty(),
    }))
}

#[tauri::command]
pub async fn auth_clear_saved_login() -> Result<(), String> {
    let scope = Scope::current();
    clear_saved_login(&scope)
}

#[tauri::command]
pub async fn auth_email_register(
    app: tauri::AppHandle,
    email: String,
    password: String,
    display_name: String,
    code: String,
    operation_id: Option<String>,
    remember_password: Option<bool>,
) -> Result<PublicSession, String> {
    ensure_client_login_enabled().await?;
    let scope = Scope::current();
    let generation =
        begin_intent(operation_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()))?;
    cancel_any_oauth(&app)?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    let public = email_auth(
        &app,
        &scope,
        "email/register",
        json!({"email":email,"password":password,"displayName":display_name,"code":code}),
        generation,
    )
    .await?;
    if remember_password == Some(true) {
        let saved_email = if !public.account.email.trim().is_empty() {
            public.account.email.as_str()
        } else {
            email.as_str()
        };
        if let Err(err) = save_saved_login(&scope, saved_email, &password) {
            eprintln!("[auth] failed to save local remembered login after register: {err}");
        }
    }
    Ok(public)
}
#[tauri::command]
pub async fn auth_email_login(
    app: tauri::AppHandle,
    email: String,
    password: Option<String>,
    operation_id: Option<String>,
    remember_password: Option<bool>,
    use_saved_password: Option<bool>,
) -> Result<PublicSession, String> {
    ensure_client_login_enabled().await?;
    let scope = Scope::current();
    let generation =
        begin_intent(operation_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()))?;
    cancel_any_oauth(&app)?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    let effective_password = resolve_login_password(&scope, &email, password, use_saved_password)?;
    let public = email_auth(
        &app,
        &scope,
        "email/login",
        json!({"email":email,"password":effective_password}),
        generation,
    )
    .await?;
    match remember_password {
        Some(true) => {
            let saved_email = if !public.account.email.trim().is_empty() {
                public.account.email.as_str()
            } else {
                email.as_str()
            };
            if let Err(err) = save_saved_login(&scope, saved_email, &effective_password) {
                eprintln!("[auth] failed to save local remembered login: {err}");
            }
        }
        Some(false) => {
            let _ = clear_saved_login(&scope);
        }
        None => {}
    }
    Ok(public)
}

#[tauri::command]
pub async fn auth_reset_email_password(
    app: tauri::AppHandle,
    email: String,
    code: String,
    password: String,
    operation_id: Option<String>,
    remember_password: Option<bool>,
) -> Result<PublicSession, String> {
    ensure_client_login_enabled().await?;
    let scope = Scope::current();
    let generation =
        begin_intent(operation_id.unwrap_or_else(|| uuid::Uuid::new_v4().to_string()))?;
    cancel_any_oauth(&app)?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    let public = email_auth(
        &app,
        &scope,
        "email/reset-password",
        json!({"email":email,"code":code,"password":password}),
        generation,
    )
    .await?;
    let saved_email = if !public.account.email.trim().is_empty() {
        public.account.email.as_str()
    } else {
        email.as_str()
    };
    match remember_password {
        Some(true) => {
            if let Err(err) = save_saved_login(&scope, saved_email, &password) {
                eprintln!("[auth] failed to save local remembered login after reset: {err}");
            }
        }
        Some(false) => {
            let _ = clear_saved_login(&scope);
        }
        None => {
            sync_saved_login_after_password_change(&scope, saved_email, &password);
        }
    }
    Ok(public)
}

#[tauri::command]
pub async fn auth_get_session(app: tauri::AppHandle) -> Result<Option<PublicSession>, String> {
    let scope = Scope::current();
    let generation = intent_generation()?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    let Some(mut stored) = usable_stored(&scope)? else {
        emit_session(&app, &scope, None);
        return Ok(None);
    };
    let http = client()?;
    let response = send_with_failover(&scope, FailoverPolicy::Idempotent, |base| {
        http.get(Scope::auth_url_on(base, "session"))
            .bearer_auth(&stored.token)
    })
    .await;
    let response = match response {
        Ok(response) => match authenticated_response(&scope, response).await {
            Ok(response) => response,
            Err(err) => {
                emit_invalidation(&app, &scope, &err);
                return Err(err);
            }
        },
        // Offline fallback is the same environment's unexpired secure snapshot.
        Err(_) => return with_current_intent(&scope, generation, || Ok(Some(stored.public()))),
    };
    let payload: Value = response
        .json()
        .await
        .map_err(|_| "无法解析账号信息".to_string())?;
    stored.account =
        serde_json::from_value(payload.get("account").cloned().ok_or("响应缺少账号信息")?)
            .map_err(|_| "无法解析账号信息".to_string())?;
    if stored.account.status != "ACTIVE" {
        let err = invalidate(&scope, "账号已被禁用，请联系管理员处理");
        emit_invalidation(&app, &scope, &err);
        return Err(err);
    }
    with_current_intent(&scope, generation, || {
        save_stored(&scope, &stored)?;
        let public = stored.public();
        emit_session(&app, &scope, Some(public.clone()));
        Ok(Some(public))
    })
}
#[tauri::command]
pub async fn auth_refresh(app: tauri::AppHandle) -> Result<PublicSession, String> {
    let scope = Scope::current();
    let generation = intent_generation()?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    let Some(stored) = usable_stored(&scope)? else {
        let err = "unauthorized:未登录".to_string();
        emit_invalidation(&app, &scope, &err);
        return Err(err);
    };
    let http = client()?;
    let response = send_with_failover(&scope, FailoverPolicy::ConnectOnly, |base| {
        http.post(Scope::auth_url_on(base, "refresh"))
            .bearer_auth(&stored.token)
    })
    .await
    .map_err(|_| "网络请求失败，请检查网络后重试".to_string())?;
    let response = match authenticated_response(&scope, response).await {
        Ok(response) => response,
        Err(err) => {
            emit_invalidation(&app, &scope, &err);
            return Err(err);
        }
    };
    let wire = response
        .json::<Session>()
        .await
        .map_err(|_| "无法解析登录结果".to_string())?;
    let stale_token = wire.token.clone();
    let result = with_current_intent(&scope, generation, || {
        let public = store_wire(&scope, wire)?;
        emit_session(&app, &scope, Some(public.clone()));
        Ok(public)
    });
    if result.is_err() {
        revoke_unstored_session(scope, stale_token);
    }
    result
}
#[tauri::command]
pub async fn auth_logout(app: tauri::AppHandle) -> Result<(), String> {
    let scope = Scope::current();
    let generation = begin_intent(uuid::Uuid::new_v4().to_string())?;
    cancel_any_oauth(&app)?;
    let _guard = AUTH_LOCK.lock().await;
    let legacy = cleanup_legacy();
    let stored = match load_stored(&scope) {
        Ok(stored) => stored,
        Err(_) => {
            eprintln!("[auth] credentials unreadable during logout; clearing the entry anyway");
            None
        }
    };
    // Clear locally before any network wait; logout cannot revive a local session.
    with_current_intent(&scope, generation, || {
        clear_stored(&scope)?;
        emit_session(&app, &scope, None);
        Ok(())
    })?;
    if let Some(stored) = stored {
        let http = client()?;
        match send_with_failover(&scope, FailoverPolicy::ConnectOnly, |base| {
            http.post(Scope::auth_url_on(base, "logout"))
                .bearer_auth(&stored.token)
        })
        .await
        {
            Ok(response)
                if response.status().is_success()
                    || response.status() == reqwest::StatusCode::UNAUTHORIZED =>
            {
                ()
            }
            Ok(_) => eprintln!("[auth] remote logout failed after local credentials were cleared"),
            Err(_) => {
                eprintln!("[auth] remote logout unavailable after local credentials were cleared")
            }
        }
    }
    legacy
}
async fn bind_identity(
    scope: &Scope,
    stored: &StoredSession,
    contributor_id: &str,
    nickname: &str,
) -> Result<(), String> {
    let http = client()?;
    let payload = json!({"contributorId":contributor_id,"nickname":nickname});
    let response = send_with_failover(scope, FailoverPolicy::ConnectOnly, |base| {
        http.post(Scope::auth_url_on(base, "bind-contributor"))
            .bearer_auth(&stored.token)
            .json(&payload)
    })
    .await
    .map_err(|_| "网络请求失败，请检查网络后重试".to_string())?;
    authenticated_response(scope, response).await?;
    Ok(())
}
#[tauri::command]
pub async fn auth_bind_contributor(
    app: tauri::AppHandle,
    contributor_id: String,
    nickname: String,
) -> Result<(), String> {
    let scope = Scope::current();
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    let Some(stored) = usable_stored(&scope)? else {
        let err = "unauthorized:未登录".to_string();
        emit_invalidation(&app, &scope, &err);
        return Err(err);
    };
    let result = bind_identity(&scope, &stored, &contributor_id, &nickname).await;
    if let Err(err) = &result {
        emit_invalidation(&app, &scope, err);
    }
    result
}

fn market_url(scope: &Scope, method: &str, path: &str) -> Result<reqwest::Url, String> {
    if !path.starts_with('/') || path.starts_with("//") || path.contains('\\') || path.len() > 512 {
        return Err("不支持的投稿请求地址".into());
    }
    let base = reqwest::Url::parse(&scope.base).map_err(|_| "接口环境地址无效".to_string())?;
    let url = base
        .join(path)
        .map_err(|_| "不支持的投稿请求地址".to_string())?;
    if url.origin() != base.origin() || url.fragment().is_some() {
        return Err("不支持的投稿请求地址".into());
    }
    let allowed = match (method, url.path()) {
        ("GET", "/api/market/submissions") => {
            let pairs: Vec<_> = url.query_pairs().collect();
            pairs.len() <= 1
                && pairs.iter().all(|(key, value)| {
                    key == "contributorId" && uuid::Uuid::parse_str(value).is_ok()
                })
        }
        ("POST", "/api/market/submissions" | "/api/market/submissions/token") => {
            url.query().is_none()
        }
        _ => false,
    };
    if !allowed {
        return Err("不支持的投稿请求".into());
    }
    Ok(url)
}
fn account_body(mut body: Value, stored: &StoredSession) -> Result<Value, String> {
    let object = body.as_object_mut().ok_or("投稿请求内容无效")?;
    object.insert(
        "contributorId".into(),
        Value::String(stored.contributor_id.clone()),
    );
    Ok(body)
}
async fn market_request(
    scope: &Scope,
    method: String,
    path: String,
    body: Option<Value>,
    authenticated: Option<bool>,
) -> Result<Value, String> {
    let method = method.to_uppercase();
    let mut url = market_url(scope, &method, &path)?;
    let mut stored = if authenticated == Some(false) {
        None
    } else if !crate::features::client_login_enabled() {
        if authenticated == Some(true) {
            return Err("登录功能暂未开放，请稍后再试".into());
        }
        None
    } else {
        match load_stored_strict(scope)? {
            Some(session) if session.usable() => Some(session),
            Some(_) => return Err(invalidate(scope, "登录已过期，请重新登录")),
            None => None,
        }
    };
    if authenticated == Some(true) && stored.is_none() {
        return Err("unauthorized:未登录".into());
    }
    let mut body = body.unwrap_or_else(|| json!({}));
    if let Some(session) = stored.as_mut() {
        if method == "GET" {
            url.set_query(None);
        }
        if method == "POST" {
            if !session.contributor_bound {
                bind_identity(
                    scope,
                    session,
                    &session.contributor_id,
                    &session.account.display_name,
                )
                .await?;
                session.contributor_bound = true;
                save_stored(scope, session)?;
            }
            body = account_body(body, session)?;
        }
    }
    let relative = match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_string(),
    };
    let req_method = if method == "GET" {
        reqwest::Method::GET
    } else {
        reqwest::Method::POST
    };
    let policy = if req_method == reqwest::Method::GET {
        FailoverPolicy::Idempotent
    } else {
        FailoverPolicy::ConnectOnly
    };
    let http = client()?;
    let response = send_with_failover(scope, policy, |base| {
        let mut request = http.request(req_method.clone(), format!("{base}{relative}"));
        if let Some(session) = &stored {
            request = request.bearer_auth(&session.token);
        }
        if req_method == reqwest::Method::POST {
            request = request.json(&body);
        }
        request
    })
    .await
    .map_err(|_| "网络请求失败，请检查网络后重试".to_string())?;
    let response = if stored.is_some() {
        authenticated_response(scope, response).await?
    } else if response.status().is_success() {
        response
    } else {
        return Err(api_error(response).await);
    };
    response.json().await.map_err(|_| "无法解析投稿响应".into())
}
#[tauri::command]
pub async fn auth_market_request(
    app: tauri::AppHandle,
    method: String,
    path: String,
    body: Option<Value>,
    authenticated: Option<bool>,
) -> Result<Value, String> {
    let scope = Scope::current();
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    let result = market_request(&scope, method, path, body, authenticated).await;
    if let Err(err) = &result {
        emit_invalidation(&app, &scope, err);
    }
    result
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PlanMarketAuthMode {
    None,
    Optional,
    Required,
}

fn parse_plan_market_auth_mode(raw: Option<String>) -> Result<PlanMarketAuthMode, String> {
    match raw.as_deref().unwrap_or("optional") {
        "none" => Ok(PlanMarketAuthMode::None),
        "optional" => Ok(PlanMarketAuthMode::Optional),
        "required" => Ok(PlanMarketAuthMode::Required),
        _ => Err("validation_failed:不支持的鉴权模式".into()),
    }
}

fn valid_plan_market_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        && !matches!(
            id,
            "categories" | "mine" | "favorites" | "check-icc" | "upload-token"
        )
}

fn plan_market_url(scope: &Scope, method: &str, path: &str) -> Result<reqwest::Url, String> {
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.contains('\\')
        || path.contains('#')
        || path.len() > 1024
        || path.chars().any(|c| c.is_control())
    {
        return Err("不支持的方案广场请求地址".into());
    }
    let raw_path = path.split_once('?').map(|(p, _)| p).unwrap_or(path);
    let raw_path_lower = raw_path.to_ascii_lowercase();
    if raw_path.contains("..")
        || raw_path.contains("//")
        || raw_path_lower.contains("%2e")
        || raw_path_lower.contains("%2f")
        || raw_path_lower.contains("%5c")
    {
        return Err("不支持的方案广场请求地址".into());
    }
    let base = reqwest::Url::parse(&scope.base).map_err(|_| "接口环境地址无效".to_string())?;
    let url = base
        .join(path)
        .map_err(|_| "不支持的方案广场请求地址".to_string())?;
    if url.origin() != base.origin() || url.fragment().is_some() || url.path() != raw_path {
        return Err("不支持的方案广场请求地址".into());
    }
    let rest = url
        .path()
        .strip_prefix("/api/market/plans")
        .ok_or_else(|| "不支持的方案广场请求".to_string())?;
    let allowed = match (method, rest) {
        ("GET", "") => {
            let pairs: Vec<_> = url.query_pairs().collect();
            pairs.len() <= 16
                && pairs.iter().all(|(key, _)| {
                    matches!(
                        key.as_ref(),
                        "q" | "parentCategory"
                            | "category"
                            | "hasIcc"
                            | "sort"
                            | "limit"
                            | "offset"
                    )
                })
        }
        ("GET", "/categories") => url.query().is_none(),
        ("GET", "/mine" | "/favorites") => {
            let pairs: Vec<_> = url.query_pairs().collect();
            pairs.len() <= 8
                && pairs
                    .iter()
                    .all(|(key, _)| matches!(key.as_ref(), "limit" | "offset"))
        }
        ("POST", "" | "/check-icc" | "/upload-token") => url.query().is_none(),
        _ => {
            if url.query().is_some() {
                false
            } else if let Some(sub) = rest.strip_prefix('/') {
                let mut parts = sub.split('/');
                match (parts.next(), parts.next(), parts.next()) {
                    (Some(id), None, None) if valid_plan_market_id(id) => {
                        matches!(method, "GET" | "PATCH" | "DELETE")
                    }
                    (Some(id), Some(action), None) if valid_plan_market_id(id) => matches!(
                        (method, action),
                        ("POST", "import" | "like" | "favorite" | "reports")
                            | ("DELETE", "like" | "favorite")
                    ),
                    _ => false,
                }
            } else {
                false
            }
        }
    };
    if !allowed {
        return Err("不支持的方案广场请求".into());
    }
    Ok(url)
}

fn plan_market_route_requires_publish(method: &str, url_path: &str) -> bool {
    match (method, url_path) {
        (
            "POST",
            "/api/market/plans" | "/api/market/plans/check-icc" | "/api/market/plans/upload-token",
        ) => true,
        ("PATCH" | "DELETE", path) => path
            .strip_prefix("/api/market/plans/")
            .is_some_and(|rest| !rest.contains('/')),
        _ => false,
    }
}

fn format_plan_market_error(status: u16, body: &Value) -> String {
    let code = body
        .get("error")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let field = body
        .get("field")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let message = body
        .get("message")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    match (code, status) {
        (Some("content_rejected"), _) => {
            let msg = message.unwrap_or("内容包含违规词，请修改后重试");
            format!("content_rejected:{field}:{msg}")
        }
        (Some("feature_disabled"), _) | (_, 503) => {
            let msg = message.unwrap_or("方案广场暂未开放");
            format!("feature_disabled:{msg}")
        }
        (Some("unauthorized"), _) | (_, 401) => {
            let msg = message.unwrap_or("登录已失效，请重新登录");
            format!("unauthorized:{msg}")
        }
        (Some("rate_limited"), _) | (_, 429) => {
            let msg = message.unwrap_or("操作过于频繁，请稍后再试");
            format!("rate_limited:{msg}")
        }
        (Some("duplicate"), _) | (_, 409) => {
            let msg = message.unwrap_or("请勿重复操作");
            format!("duplicate:{msg}")
        }
        (Some("forbidden"), _) | (_, 403) => {
            let msg = message.unwrap_or("没有权限执行该操作");
            format!("forbidden:{msg}")
        }
        (Some("not_found"), _) | (_, 404) => {
            let msg = message.unwrap_or("内容不存在或已下架");
            format!("not_found:{msg}")
        }
        (Some("validation_failed"), _) | (_, 400) => {
            let msg = message.unwrap_or("请求参数无效，请检查后重试");
            format!("validation_failed:{msg}")
        }
        _ => message.unwrap_or("请求失败，请稍后再试").to_string(),
    }
}

async fn plan_market_api_error(resp: reqwest::Response) -> String {
    let status = resp.status().as_u16();
    let body: Value = resp.json().await.unwrap_or(Value::Null);
    format_plan_market_error(status, &body)
}

fn plan_market_client() -> Result<reqwest::Client, String> {
    server_env::http_client_builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| "无法创建方案广场网络连接".into())
}

async fn send_plan_market_http(
    http: &reqwest::Client,
    scope: &Scope,
    method: reqwest::Method,
    url: &reqwest::Url,
    body: Option<&Value>,
    token: Option<&str>,
) -> Result<reqwest::Response, String> {
    let relative = match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_string(),
    };
    let policy = if method == reqwest::Method::GET {
        FailoverPolicy::Idempotent
    } else {
        FailoverPolicy::ConnectOnly
    };
    send_with_failover(scope, policy, |base| {
        let mut request = http.request(method.clone(), format!("{base}{relative}"));
        if let Some(bearer) = token {
            request = request.bearer_auth(bearer);
        }
        if matches!(method, reqwest::Method::POST | reqwest::Method::PATCH) {
            if let Some(payload) = body.filter(|v| !v.is_null()) {
                request = request.json(payload);
            }
        }
        request
    })
    .await
    .map_err(|_| "网络请求失败，请检查网络后重试".to_string())
}

async fn parse_plan_market_json(response: reqwest::Response) -> Result<Value, String> {
    const MAX_PLAN_MARKET_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
    if response.status() == reqwest::StatusCode::NO_CONTENT {
        return Ok(Value::Null);
    }
    if response
        .content_length()
        .is_some_and(|size| size > MAX_PLAN_MARKET_RESPONSE_BYTES as u64)
    {
        return Err("方案广场响应超过大小限制".into());
    }
    let mut response = response;
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "读取方案广场响应失败".to_string())?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_PLAN_MARKET_RESPONSE_BYTES {
            return Err("方案广场响应超过大小限制".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(&bytes).map_err(|_| "无法解析方案广场响应".into())
}

async fn plan_market_request_inner(
    scope: &Scope,
    method: String,
    path: String,
    body: Option<Value>,
    auth_mode: PlanMarketAuthMode,
    market_enabled: bool,
    publish_enabled: bool,
) -> Result<Value, String> {
    let method_upper = method.to_uppercase();
    let url = plan_market_url(scope, &method_upper, &path)?;
    if !market_enabled {
        return Err("feature_disabled:方案广场暂未开放".into());
    }
    if plan_market_route_requires_publish(&method_upper, url.path()) && !publish_enabled {
        return Err("feature_disabled:方案发布暂未开放".into());
    }
    let req_method = match method_upper.as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        _ => return Err("不支持的方案广场请求".into()),
    };
    let http = plan_market_client()?;

    match auth_mode {
        PlanMarketAuthMode::None => {
            let response =
                send_plan_market_http(&http, scope, req_method, &url, body.as_ref(), None).await?;
            if !response.status().is_success() {
                return Err(plan_market_api_error(response).await);
            }
            parse_plan_market_json(response).await
        }
        PlanMarketAuthMode::Optional => {
            let token = if crate::features::client_login_enabled() {
                let _guard = AUTH_LOCK.lock().await;
                if let Err(err) = cleanup_legacy() {
                    eprintln!("[plan-market] optional auth legacy cleanup failed: {err}");
                }
                match usable_stored(scope) {
                    Ok(Some(session)) => Some(session.token),
                    Ok(None) => None,
                    Err(err) => {
                        eprintln!(
                            "[plan-market] optional auth unavailable, falling back to anonymous: {err}"
                        );
                        None
                    }
                }
            } else {
                None
            };
            let response = send_plan_market_http(
                &http,
                scope,
                req_method.clone(),
                &url,
                body.as_ref(),
                token.as_deref(),
            )
            .await?;
            if response.status() == reqwest::StatusCode::UNAUTHORIZED
                && token.is_some()
                && req_method == reqwest::Method::GET
            {
                // Optional GET degrades gracefully to anonymous so a stale token never breaks public browsing.
                let retry =
                    send_plan_market_http(&http, scope, req_method, &url, body.as_ref(), None)
                        .await?;
                if !retry.status().is_success() {
                    return Err(plan_market_api_error(retry).await);
                }
                return parse_plan_market_json(retry).await;
            }
            if !response.status().is_success() {
                return Err(plan_market_api_error(response).await);
            }
            parse_plan_market_json(response).await
        }
        PlanMarketAuthMode::Required => {
            let _guard = AUTH_LOCK.lock().await;
            cleanup_legacy()?;
            if !crate::features::client_login_enabled() {
                return Err("unauthorized:请先登录".into());
            }
            let Some(stored) = usable_stored(scope)? else {
                return Err("unauthorized:请先登录".into());
            };
            let response = send_plan_market_http(
                &http,
                scope,
                req_method,
                &url,
                body.as_ref(),
                Some(&stored.token),
            )
            .await?;
            if response.status() == reqwest::StatusCode::UNAUTHORIZED {
                return match authenticated_response(scope, response).await {
                    Ok(_) => Err("unauthorized:登录已失效，请重新登录".into()),
                    Err(err) => Err(err),
                };
            }
            if !response.status().is_success() {
                let err = plan_market_api_error(response).await;
                if err.starts_with("unauthorized:") {
                    return Err(invalidate(scope, err.trim_start_matches("unauthorized:")));
                }
                return Err(err);
            }
            parse_plan_market_json(response).await
        }
    }
}

#[tauri::command]
pub async fn plan_market_request(
    app: tauri::AppHandle,
    method: String,
    path: String,
    body: Option<Value>,
    auth_mode: Option<String>,
) -> Result<Value, String> {
    let mode = parse_plan_market_auth_mode(auth_mode)?;
    let scope = Scope::current();
    let result = plan_market_request_inner(
        &scope,
        method,
        path,
        body,
        mode,
        crate::features::plan_market_enabled(),
        crate::features::plan_market_publish_enabled(),
    )
    .await;
    if mode == PlanMarketAuthMode::Required {
        if let Err(err) = &result {
            emit_invalidation(&app, &scope, err);
        }
    }
    result
}

// 云同步只持有账号/环境身份，实际 Bearer 在每次请求时重新从安全存储读取。
// 令牌刷新可继续；新登录、退出和环境切换会使旧操作代号失效。
#[derive(Clone)]
pub(crate) struct SyncAuthorization {
    scope: Scope,
    account_id: String,
    generation: u64,
}

impl SyncAuthorization {
    pub(crate) async fn capture() -> Result<Self, String> {
        let scope = Scope::current();
        let generation = intent_generation()?;
        let _guard = AUTH_LOCK.lock().await;
        cleanup_legacy()?;
        with_current_intent(&scope, generation, || {
            let session = load_stored_strict(&scope)?
                .filter(StoredSession::usable)
                .ok_or("unauthorized:请先登录后使用云备份")?;
            Ok(Self {
                scope: scope.clone(),
                account_id: session.account.id,
                generation,
            })
        })
    }

    pub(crate) fn with_current<T>(
        &self,
        apply: impl FnOnce() -> Result<T, String>,
    ) -> Result<T, String> {
        with_current_intent(&self.scope, self.generation, || {
            let session = load_stored_strict(&self.scope)?
                .filter(StoredSession::usable)
                .ok_or("unauthorized:登录已失效，请重新登录")?;
            if session.account.id != self.account_id {
                return Err("cancelled:账号已经切换，请重新打开云备份".into());
            }
            apply()
        })
    }

    pub(crate) fn owner_key(&self) -> String {
        format!("{}:{}", self.scope.env, self.account_id)
    }

    pub(crate) async fn request_json<T: serde::de::DeserializeOwned>(
        &self,
        app: &tauri::AppHandle,
        method: reqwest::Method,
        route: &str,
        body: Option<&Value>,
    ) -> Result<T, String> {
        if !matches!(
            (method.as_str(), route),
            ("GET", "/api/market/sync" | "/api/market/sync/status")
                | (
                    "POST",
                    "/api/market/sync/push"
                        | "/api/market/sync/commit"
                        | "/api/market/sync/download-tokens"
                )
        ) {
            return Err("不支持的云同步地址".into());
        }
        let _guard = AUTH_LOCK.lock().await;
        let token = self.with_current(|| {
            load_stored_strict(&self.scope)?
                .map(|s| s.token)
                .ok_or("unauthorized:未登录".into())
        })?;
        let http = server_env::http_client_builder()
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(45))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|_| "无法创建云备份网络连接")?;
        let policy = if method == reqwest::Method::GET {
            FailoverPolicy::Idempotent
        } else {
            FailoverPolicy::ConnectOnly
        };
        let response = send_with_failover(&self.scope, policy, |base| {
            let mut request = http
                .request(method.clone(), format!("{base}{route}"))
                .bearer_auth(&token);
            if let Some(value) = body {
                request = request.json(value);
            }
            request
        })
        .await
        .map_err(|_| "云备份网络请求失败，请稍后重试".to_string())?;
        self.with_current(|| Ok(()))?;
        let response = match authenticated_response(&self.scope, response).await {
            Ok(response) => response,
            Err(error) => {
                emit_invalidation(app, &self.scope, &error);
                return Err(error);
            }
        };
        if response
            .content_length()
            .is_some_and(|size| size > 2 * 1024 * 1024)
        {
            return Err("云备份响应超过大小限制".into());
        }
        let mut response = response;
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| "读取云备份响应失败")? {
            if bytes.len() + chunk.len() > 2 * 1024 * 1024 {
                return Err("云备份响应超过大小限制".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        self.with_current(|| {
            serde_json::from_slice(&bytes).map_err(|_| "云备份响应格式无效".into())
        })
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OAuthStart {
    attempt_id: String,
    url: String,
}
struct OAuthAttempt {
    id: String,
    scope: Scope,
    cancelled: AtomicBool,
    generation: u64,
    provider: String,
    link_owner: Option<StoredSession>,
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct OAuthEvent {
    attempt_id: String,
    api_env: String,
    status: &'static str,
    provider: String,
    purpose: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    session: Option<PublicSession>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
}
fn emit_oauth(
    app: &tauri::AppHandle,
    attempt: &OAuthAttempt,
    status: &'static str,
    session: Option<PublicSession>,
    message: Option<String>,
) {
    let event = OAuthEvent {
        attempt_id: attempt.id.clone(),
        api_env: attempt.scope.env.clone(),
        status,
        provider: attempt.provider.clone(),
        purpose: if attempt.link_owner.is_some() {
            "link"
        } else {
            "login"
        },
        session,
        message,
    };
    if app.emit("auth://oauth", event).is_err() {
        eprintln!("[auth] failed to emit OAuth state");
    }
}
fn cancel_any_oauth(app: &tauri::AppHandle) -> Result<(), String> {
    let old = OAUTH
        .lock()
        .map_err(|_| "登录状态锁不可用".to_string())?
        .take();
    if let Some(old) = old {
        old.cancelled.store(true, Ordering::Release);
        emit_oauth(app, &old, "cancelled", None, None);
    }
    Ok(())
}
fn invalidate_environment_intent() -> Result<Option<Arc<OAuthAttempt>>, String> {
    // Finish the intent-lock phase before touching the OAuth lock.
    begin_intent(uuid::Uuid::new_v4().to_string())?;
    let old = OAUTH
        .lock()
        .map_err(|_| "登录状态锁不可用".to_string())?
        .take();
    if let Some(old) = &old {
        old.cancelled.store(true, Ordering::Release);
    }
    Ok(old)
}
pub(crate) fn environment_changed(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(old) = invalidate_environment_intent()? {
        emit_oauth(app, &old, "cancelled", None, None);
    }
    Ok(())
}
#[tauri::command]
pub async fn auth_cancel_oauth(app: tauri::AppHandle, attempt_id: String) -> Result<(), String> {
    let mut active = OAUTH.lock().map_err(|_| "登录状态锁不可用".to_string())?;
    let old = if active.as_ref().is_some_and(|a| a.id == attempt_id) {
        active.take()
    } else {
        None
    };
    drop(active);
    if let Some(old) = old {
        old.cancelled.store(true, Ordering::Release);
        emit_oauth(&app, &old, "cancelled", None, None);
    }
    Ok(())
}
fn finish_attempt(
    app: &tauri::AppHandle,
    attempt: &OAuthAttempt,
    status: &'static str,
    session: Option<PublicSession>,
    message: Option<String>,
) {
    let Ok(mut active) = OAUTH.lock() else {
        eprintln!("[auth] OAuth state lock unavailable");
        return;
    };
    if !active.as_ref().is_some_and(|a| a.id == attempt.id)
        || attempt.cancelled.load(Ordering::Acquire)
    {
        return;
    }
    active.take();
    drop(active);
    emit_oauth(app, attempt, status, session, message);
}
fn oauth_current(attempt: &OAuthAttempt) -> bool {
    !attempt.cancelled.load(Ordering::Acquire)
        && intent_generation().ok() == Some(attempt.generation)
        && Scope::current().env == attempt.scope.env
        && OAUTH
            .lock()
            .map(|a| a.as_ref().is_some_and(|a| a.id == attempt.id))
            .unwrap_or(false)
}
#[tauri::command]
pub async fn auth_github_start(app: tauri::AppHandle) -> Result<OAuthStart, String> {
    start_oauth(app, "github".into(), false, None).await
}

#[tauri::command]
pub async fn auth_oauth_start(
    app: tauri::AppHandle,
    provider: String,
) -> Result<OAuthStart, String> {
    start_oauth(app, provider, false, None).await
}

#[tauri::command]
pub async fn auth_oauth_link_start(
    app: tauri::AppHandle,
    provider: String,
    current_password: Option<String>,
) -> Result<OAuthStart, String> {
    start_oauth(app, provider, true, current_password).await
}

fn validate_oauth_provider(provider: &str) -> Result<(), String> {
    if matches!(provider, "github" | "linuxdo" | "linuxsb") {
        Ok(())
    } else {
        Err("暂不支持该登录方式".into())
    }
}

fn validate_oauth_owner(attempt: &OAuthAttempt) -> Result<(), String> {
    if let Some(owner) = &attempt.link_owner {
        let current = load_stored_strict(&attempt.scope)?.ok_or("unauthorized:请先登录")?;
        if !current.usable()
            || current.account.id != owner.account.id
            || current.token != owner.token
        {
            return Err("cancelled:绑定期间登录账号或会话已变化，请重新操作".into());
        }
    }
    Ok(())
}

fn validate_oauth_link_result(attempt: &OAuthAttempt, session: &Session) -> Result<(), String> {
    if attempt
        .link_owner
        .as_ref()
        .is_some_and(|owner| owner.account.id != session.account.id || owner.token == session.token)
    {
        return Err("绑定结果与当前账号不匹配，请重新操作".into());
    }
    Ok(())
}

async fn start_oauth(
    app: tauri::AppHandle,
    provider: String,
    linking: bool,
    current_password: Option<String>,
) -> Result<OAuthStart, String> {
    ensure_client_login_enabled().await?;
    validate_oauth_provider(&provider)?;
    let scope = Scope::current();
    let generation = begin_intent(uuid::Uuid::new_v4().to_string())?;
    cancel_any_oauth(&app)?;
    let _guard = AUTH_LOCK.lock().await;
    cleanup_legacy()?;
    with_current_intent(&scope, generation, || Ok(()))?;
    if !providers(&scope)
        .await?
        .iter()
        .any(|entry| entry.id == provider)
    {
        return Err("该第三方登录方式暂未开放".into());
    }
    with_current_intent(&scope, generation, || Ok(()))?;
    let listener =
        TcpListener::bind(("127.0.0.1", 0)).map_err(|_| "无法启动本地登录回调".to_string())?;
    listener
        .set_nonblocking(true)
        .map_err(|_| "无法启动本地登录回调".to_string())?;
    let port = listener
        .local_addr()
        .map_err(|_| "无法读取登录回调端口".to_string())?
        .port();
    let link_owner = if linking {
        Some(with_current_intent(&scope, generation, || {
            usable_stored(&scope)?.ok_or("unauthorized:请先登录".into())
        })?)
    } else {
        None
    };
    let url = if let Some(owner) = &link_owner {
        let response = client()?
            .post(scope.oauth_start_url(&format!("{provider}/link/start")))
            .bearer_auth(&owner.token)
            .json(&json!({"port":port,"currentPassword":current_password}))
            .send()
            .await
            .map_err(|_| "网络请求失败，请重试")?;
        let response = match authenticated_response(&scope, response).await {
            Ok(response) => response,
            Err(err) => {
                emit_invalidation(&app, &scope, &err);
                return Err(err);
            }
        };
        let payload: Value = response.json().await.map_err(|_| "无法解析绑定授权地址")?;
        let url = payload
            .get("url")
            .and_then(Value::as_str)
            .ok_or("缺少绑定授权地址")?;
        let parsed = reqwest::Url::parse(url).map_err(|_| "绑定授权地址无效")?;
        if parsed.scheme() != "https"
            || parsed.host_str().is_none()
            || !parsed.username().is_empty()
            || parsed.password().is_some()
        {
            return Err("绑定授权地址无效".into());
        }
        url.to_string()
    } else {
        format!(
            "{}?port={port}",
            scope.oauth_start_url(&format!("{provider}/start"))
        )
    };
    with_current_intent(&scope, generation, || Ok(()))?;
    let attempt = Arc::new(OAuthAttempt {
        id: uuid::Uuid::new_v4().to_string(),
        scope,
        cancelled: AtomicBool::new(false),
        generation,
        provider,
        link_owner,
    });
    validate_oauth_owner(&attempt)?;
    *OAUTH.lock().map_err(|_| "登录状态锁不可用".to_string())? = Some(attempt.clone());
    let result = OAuthStart {
        attempt_id: attempt.id.clone(),
        url,
    };
    std::thread::spawn(move || {
        match wait_for_ticket(
            listener,
            &attempt.cancelled,
            Instant::now() + LISTEN_TIMEOUT,
        ) {
            TicketResult::Ticket(ticket) => {
                tauri::async_runtime::spawn(async move {
                    complete_oauth(app, attempt, ticket).await;
                });
            }
            TicketResult::Timeout => finish_attempt(
                &app,
                &attempt,
                "timeout",
                None,
                Some("第三方授权等待超时，请重新操作".into()),
            ),
            TicketResult::Cancelled => (),
            TicketResult::Error => finish_attempt(
                &app,
                &attempt,
                "error",
                None,
                Some("本地登录回调失败，请重试".into()),
            ),
        }
    });
    Ok(result)
}
async fn complete_oauth(app: tauri::AppHandle, attempt: Arc<OAuthAttempt>, ticket: String) {
    let _guard = AUTH_LOCK.lock().await;
    if !oauth_current(&attempt) {
        finish_attempt(&app, &attempt, "cancelled", None, None);
        return;
    }
    if let Err(error) = validate_oauth_owner(&attempt) {
        finish_attempt(&app, &attempt, "error", None, Some(error));
        return;
    }
    let request = if let Some(owner) = &attempt.link_owner {
        match client() {
            Ok(http) => {
                let payload = json!({"ticket":ticket});
                send_with_failover(&attempt.scope, FailoverPolicy::ConnectOnly, |base| {
                    http.post(Scope::auth_url_on(base, "oauth/link/complete"))
                        .bearer_auth(&owner.token)
                        .json(&payload)
                })
                .await
                .map_err(|_| "网络请求失败，请重试".into())
            }
            Err(error) => Err(error),
        }
    } else {
        post_json(&attempt.scope, "ticket", &json!({"ticket":ticket})).await
    };
    let response = match request {
        Ok(response) => response,
        Err(err) => {
            finish_attempt(&app, &attempt, "error", None, Some(err));
            return;
        }
    };
    if !response.status().is_success() {
        let err = if attempt.link_owner.is_some() {
            match authenticated_response(&attempt.scope, response).await {
                Ok(_) => unreachable!(),
                Err(err) => {
                    emit_invalidation(&app, &attempt.scope, &err);
                    err
                }
            }
        } else {
            api_error(response).await
        };
        finish_attempt(&app, &attempt, "error", None, Some(err));
        return;
    }
    let wire = match response.json::<Session>().await {
        Ok(wire) => wire,
        Err(_) => {
            finish_attempt(
                &app,
                &attempt,
                "error",
                None,
                Some("无法解析第三方授权结果".into()),
            );
            return;
        }
    };
    // Cancellation and secure persistence share the same short synchronous lock.
    // No std Mutex guard is held across an await.
    let stale_token = (valid_token(&wire.token)
        && attempt
            .link_owner
            .as_ref()
            .is_none_or(|owner| owner.token != wire.token))
    .then(|| wire.token.clone());
    let public = with_current_intent(&attempt.scope, attempt.generation, || {
        let mut active = OAUTH.lock().map_err(|_| "登录状态锁不可用".to_string())?;
        if attempt.cancelled.load(Ordering::Acquire)
            || Scope::current().env != attempt.scope.env
            || !active.as_ref().is_some_and(|a| a.id == attempt.id)
        {
            return Err("cancelled:第三方授权已取消".into());
        }
        validate_oauth_owner(&attempt)?;
        validate_oauth_link_result(&attempt, &wire)?;
        let result = store_wire(&attempt.scope, wire);
        active.take();
        if let Ok(public) = &result {
            emit_session(&app, &attempt.scope, Some(public.clone()));
            emit_oauth(&app, &attempt, "success", Some(public.clone()), None);
        }
        result
    });
    match public {
        Ok(_) => (),
        Err(err) if err.starts_with("cancelled:") => {
            if let Some(token) = stale_token {
                revoke_unstored_session(attempt.scope.clone(), token);
            }
            finish_attempt(&app, &attempt, "cancelled", None, None);
        }
        Err(err) => {
            if let Some(token) = stale_token {
                revoke_unstored_session(attempt.scope.clone(), token);
            }
            emit_oauth(&app, &attempt, "error", None, Some(err));
        }
    }
}

enum TicketResult {
    Ticket(String),
    Timeout,
    Cancelled,
    Error,
}
fn wait_for_ticket(
    listener: TcpListener,
    cancelled: &AtomicBool,
    deadline: Instant,
) -> TicketResult {
    loop {
        if cancelled.load(Ordering::Acquire) {
            return TicketResult::Cancelled;
        }
        if Instant::now() >= deadline {
            return TicketResult::Timeout;
        }
        match listener.accept() {
            Ok((mut stream, _)) => {
                let ticket = read_ticket(&mut stream, cancelled, deadline);
                if cancelled.load(Ordering::Acquire) {
                    return TicketResult::Cancelled;
                }
                if let Some(ticket) = ticket {
                    let page = include_str!("auth_callback.html");
                    let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
                    let _ = stream.write_all(format!(
                        "HTTP/1.1 200 OK\r\n\
                         Content-Type: text/html; charset=utf-8\r\n\
                         Content-Length: {}\r\n\
                         Cache-Control: no-store\r\n\
                         Referrer-Policy: no-referrer\r\n\
                         X-Content-Type-Options: nosniff\r\n\
                         Content-Security-Policy: default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'\r\n\
                         Connection: close\r\n\r\n{page}",
                        page.len()
                    ).as_bytes());
                    return TicketResult::Ticket(ticket);
                }
                let _ = stream.set_write_timeout(Some(Duration::from_millis(250)));
                let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
            }
            Err(err) if err.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(20))
            }
            Err(_) => return TicketResult::Error,
        }
    }
}
fn read_ticket(
    stream: &mut TcpStream,
    cancelled: &AtomicBool,
    oauth_deadline: Instant,
) -> Option<String> {
    let deadline = oauth_deadline.min(Instant::now() + Duration::from_millis(500));
    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    while head.len() < 4096 {
        if cancelled.load(Ordering::Acquire) {
            return None;
        }
        let remaining = deadline.checked_duration_since(Instant::now())?;
        stream
            .set_read_timeout(Some(remaining.min(Duration::from_millis(100))))
            .ok()?;
        let count = stream.read(&mut buf).ok()?;
        if count == 0 {
            return None;
        }
        head.extend_from_slice(&buf[..count]);
        if head.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
    }
    if head.len() > 4096 || !head.windows(4).any(|w| w == b"\r\n\r\n") {
        return None;
    }
    parse_ticket(&head)
}
fn parse_ticket(head: &[u8]) -> Option<String> {
    let head = std::str::from_utf8(head).ok()?;
    let mut parts = head.lines().next()?.split_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let path = parts.next()?;
    let version = parts.next()?;
    if parts.next().is_some()
        || !matches!(version, "HTTP/1.0" | "HTTP/1.1")
        || !path.starts_with('/')
        || path.starts_with("//")
        || path.contains('\\')
    {
        return None;
    }
    let url = reqwest::Url::parse(&format!("http://127.0.0.1{path}")).ok()?;
    if url.path() != "/callback" || url.fragment().is_some() {
        return None;
    }
    let pairs: Vec<_> = url.query_pairs().collect();
    if pairs.len() != 1 || pairs[0].0 != "ticket" || !valid_token(&pairs[0].1) {
        return None;
    }
    Some(pairs[0].1.to_string())
}

#[cfg(test)]
#[path = "auth_tests.rs"]
mod hardening_tests;
